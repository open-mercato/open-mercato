# Bookings module for Open Mercato

| Field | Value |
|-------|-------|
| **Status** | Proposed |
| **Created** | 2026-08-10 (version 1), 2026-10-07 (version 4), 2026-10-27 (version 4.3), 2026-12-17 (version 4.4, readiness update for phase 1; version 4.5, the maintainer's review of that update applied), 2026-12-18 (version 4.6, the product decisions on the open questions of phase 1), 2026-12-21 (version 4.7, the owners' answers to the points version 4.6 left open) |
| **Related** | `packages/core/src/modules/planner`, `resources`, `staff`, `customers`, `catalog`, `checkout`; `.ai/specs/2026-07-15-staff-member-directory.md`; `.ai/specs/implemented/2026-05-08-staff-decouple-from-core.md`; `.ai/specs/2026-11-15-modularize-core-business-modules.md` (the module is its own package, section 14); `.ai/prototypes/bookings-module/` (interactive prototype of every screen of phases 1–4, for design review) |

Where the required spec sections are: Overview and Problem Statement — sections 1–3; User Stories —
section 4; Proposed Solution and Architecture — sections 5, 6, 8–11, 15–20; Data Models — section 7;
API Contracts — section 12; Implementation Plan — section 22; Migration & Backward Compatibility —
section 23; Frontend Architecture Contract — section 24; Risks & Impact Review — section 25; Final
Compliance Report — section 26.

This is version 4 of the proposal. Versions 1–3 were reviewed as an official module in
`open-mercato/official-modules` (PR #33). Version 4 moves the module into the core repository and
widens its scope to the whole booking domain, delivered in phases.

**TLDR.** The module adds reservations: who is busy, when, and for what. It finds
reservations that overlap and reservations that fall into unavailability. It warns when a
reservation without dates gets close to its start day. It shows everything on a timeline with
one row per subject. It stands on the existing registries of resources and people, and on the
availability schedules. It adds one pure function to the schedules — the expansion of rules into
unavailability windows, which `staff` then uses too — and in phase 2 a small additive change to
`ui` (section 23).

On top of that core it books services from the catalog — people and things needed together, picked
by name or from a pool, at a price — in days, in minutes or in days with their own hours, and opens
public booking pages for customers. Every screen and every decision has an extension point, so a
clinic, a hotel or a rental company is a configuration of the module, not a fork. Phase 1 is the
occupancy core; phases 2–4 add hours, services and self-service booking (section 4).

The module identifier is `bookings`, not `reservations`: in Open Mercato a reservation already
means stock held back in the warehouse. This document keeps the word "reservation" for the
thing the module stores; only identifiers say booking.

---

## 1. Why this module

Open Mercato has no place today that answers the question "is this resource busy?". There is a
calendar of customer meetings in `customers`. An entry there is linked to a customer and can be
linked to other records. But it is a record of a meeting, not of occupancy. It does not know about
unavailability. It does not detect that two meetings take the same resource. Anyone who needs
occupancy writes it alone, from scratch. The reservations module does not replace that calendar.
If a product wants to see a meeting on the occupancy timeline, it creates a reservation for it, or
registers the calendar as an occupancy source, so meetings count as busy time without being copied
(section 20).

**One store of occupancy for the subjects the module reserves.** The platform's configurable
calendar event types (#6688, on `main`) come with a "visit" type in the `example` module: a visit
assigns a staff member and a resource, takes advisory locks per subject, reads planner's
availability and rechecks clashes among calendar events inside one transaction. That example is a
second, small occupancy engine, and where both are enabled a doctor could be double-booked between
a calendar visit and a reservation, with neither engine seeing the other. This specification
proposes that for a subject registered in `bookings`, `bookings` is the one place that answers
"is it busy":

- a calendar whose events carry staff and resources can be registered as an occupancy source
  (section 20), so reservations see visits — warning or blocking by the source's severity;
- the visit check of the example is the proof of concept whose role `bookings` can take over: the
  calendar's own guard would consult the module's occupancy service (section 12) instead of
  keeping its own engine. Phase 1 does not touch the example — the maintainer's review of
  17 December 2026 chose that (decision 15 of section 21) — and a follow-up can propose it; the
  module is optional, so where it is not enabled the example keeps working as it does today;
- the example's lesson — an authoritative guard must validate the final input, after every
  interceptor — is what the module's shared write path does by construction (section 9).

The claim is deliberately narrow. It covers the subjects this module reserves, not every table on
the platform that records a booking: an open pull request (#11503, `property_management`) keeps
bookings and availability of its own property units in its own tables, and the two stay separate
(decision 16 of section 21, answered by the review of 17 December 2026).

A reservation is one sentence: "{subject} is busy from Tuesday to Friday, for {target}".

A subject is the thing that becomes busy. A target is the reason we reserve. On a construction
site the subject is an excavator and the target is the site. In a clinic the subject is a doctor
and the target is a patient. In a rental company the subject is equipment and the target is a
customer.

Three things are needed: a place to store this fact, a warning when two reservations overlap,
and a timeline that shows everything.

None of this depends on the industry. Only **what** is a subject and a target changes. The
mechanism stays the same.

That is why this should be an Open Mercato module, not one more feature locked inside our
application. The product adds its part: what can be reserved, which fields it carries, which
warnings it cares about. Reservations, conflicts, the timeline and occupancy come from the module.

The same holds for selling time. A clinic sells visits, a hotel sells nights, a rental company sells
days of a machine with an operator. Each is a service that takes people and things together for a
stretch of time, has a price in the catalog, and is booked by staff or by the customer on a public
page. Today each product builds this alone too. The module covers it in later phases (section 4).

What we took from the market: the public booking flow of cal.com and Calendly — a link per service,
free slots computed on the server, a request the host confirms; and the resource timeline of
dispatch tools — one row per subject, bars dragged between days. What we did not take: their
calendar sync and their own user model — Open Mercato already has customers, staff and resources,
and the module builds on them instead of keeping its own.

## 2. What the module gives

**Reservations.** An entry: "this subject is busy in this time window, for this target". A
reservation carries its own data: status, how many working days it takes, when it is expected. It
can also exist without dates — as a commitment that has not landed on the timeline yet.

**One place that knows what is busy.** Occupancy lives in the reservations table and nowhere
else. Other modules ask for it through the module's service instead of keeping their own copy.

**Conflict detection.** Two reservations of the same subject that overlap, or a reservation that
falls into an unavailability window. A conflict is visible on the timeline and goes out as an
event, from which the module's notifications are made.

**Early warning about a coverage gap.** A reservation waits without dates, and only X working
days are left until the day it must start. The module says so before it is too late. The
threshold is a setting, not a constant in code.

**View of what is free.** The timeline shows all other subjects of the same category in the same
window, so the dispatcher sees alternatives. This is not a suggestion engine and not automatic
assignment — a person decides.

**Timeline with one row per subject.** One row is one subject, reservations are bars, conflicts
are marked.

**Working calendar of the organization.** Duration is counted in working days, with free
weekdays and holidays. The calendar blocks nothing — work on Saturday is allowed, the arithmetic
only reflects reality.

**Hours and working hours** (phase 2). Reservations in minutes, a warning outside the hours a
subject works, buffers between reservations, an hourly scale and a calendar view.

**Services and pools** (phase 3). A product from the catalog that needs several people and things
at once; "any dentist" instead of one named dentist, picked by round robin; the price on the
reservation; a day with its own hours for hotel nights.

**Public booking pages** (phase 4). A link per service; the customer picks a free slot, staff
confirm, payment through `checkout`.

**Extension points** everywhere (section 20), so a product changes what the module shows and decides
without forking it.

## 3. Where it applies

The same mechanism serves three kinds of subjects:

**Equipment** — excavator, forklift, ultrasound machine, event equipment.
**Space** — meeting room, workstation, service bay.
**People** — a doctor at a visit, a technician on a job; a crew on a site after the MVP (section 6).

The module does not know what a subject is. It sees an identifier, time windows, and nothing
more. The product adds the meaning: what is a target, which fields it carries, which warnings it
cares about.

The same subjects can be sold. A visit takes a doctor, an assistant and a surgery; a hotel night
takes a room; a rental day takes a machine and an operator. The module books them as one service
(section 16).

Thanks to this, building the next reservation product on Open Mercato costs work on the product,
not on the platform.

## 4. Scope and phases

This document specifies the whole module. It is delivered in phases. Each phase ships on its
own and works without the next one. What a later phase needs from the data model, the events
and the API is fixed in phase 1, so a later phase adds tables, nullable columns, routes, screens
and new values of existing lists — a third duration unit, a third conflict mode, a new field on
the conflict object. Nothing released changes meaning.

Phase 1 is delivered first. Phases 2–4 are a roadmap with proposed contracts and acceptance
criteria, not implementation-ready specifications. Each needs its own schema-level API contracts,
accepted mockups and resolution of the applicable questions in section 21 before implementation.

### Phase 1 — occupancy core

Everything needed to plan equipment and people over days.

**Reservations, conflicts, warnings.** Storing reservations, detecting collisions, warning about
a coming coverage gap. How many days ahead to warn — a setting.

**Working calendar of the organization.** Free weekdays and a list of holidays. The engine counts
in working days but forbids nothing: work on Saturday is allowed, the arithmetic only reflects
reality. One calendar per organization, no exceptions for single subjects.

**Subjects from `staff` and `resources`** through provider plugins, and unavailability read from
`planner`, expanded by the function added to it (sections 5, 6, 10).

**Reservation target.** Light and generic, optionally linked to a customer from `customers`
(section 7.4).

**Several participants per reservation** — in the model, the engine and the API from phase 1.
The screen writes one participant; a second one is a screen change, not a contract change
(section 7.2).

**Timeline with one row per subject.** Day scale.

**Hourly scan, events and notifications** (sections 9, 12).

**Extension points** for every screen of this phase (section 20).

Two contracts are fixed in phase 1 although phase 1 uses only part of them:

- duration carries a unit — working days or minutes; phase 1 writes working days only,
- the reservation create command — and, in phase 4, the public request command — accepts an
  idempotency key, so a repeated submit returns the reservation
  already created instead of a second one. Matching on dates is not enough: two reservations of
  the same target in the same window are a normal case, and an unplaced reservation has no dates.

The idempotency key is defined once, here, for both entries:

```
scope        organization + the user who writes; for a public page, organization + page
stored       the key, a hash of the submitted payload, the reservation it created, when
same key, same payload       the reservation it created, re-read; nothing is written
same key, other payload      409, "this key was already used for another request"
valid for                    twenty-four hours: a lookup ignores an older key, so a repeat after
                             that writes a new reservation — expiry never waits for a clean-up
deleted                      every insert first deletes the organization's expired rows, and the
                             module's retention schedule deletes them for every organization
                             (5, 7.6, 14); without the scheduler, the last keys of an organization that never
                             writes again stay as rows nothing reads — key, payload hash and
                             reservation id, no personal data
stored answer                the reservation's id, not the response; a repeat re-reads the
                             reservation and answers with its current state
```

The scope keeps keys from meeting across users: on a public page every customer writes through the
same page, so the payload hash is what stops a reused key from returning another customer's
reservation. The keys live in their own table, `bookings_idempotency_keys`, not on the reservation,
so they can expire without touching it. The platform has no shared idempotency helper; the nearest
precedent is the idempotency key of `wms` inventory reservations, with a unique index. Two first
submits with the same key at the same moment race on that unique index: one inserts and writes, the
other hits the unique violation, rolls back its transaction and answers with the winner's
reservation — never with a second one.

Six things can be configured in phase 1:

1. how many days ahead to warn about a coming coverage gap,
2. free weekdays,
3. list of holidays,
4. time zone of the organization,
5. whether a conflict should warn or block the write — by default, and, when needed, differently
   for chosen subject categories,
6. which occupancy sources and which subject providers the organization uses (sections 6 and 20).

There is no rules engine behind this.

One thing that is easy to confuse with automatic assignment: **the view of free subjects is in
phase 1.** When a date collides or a target is left without a subject, the timeline still shows
all other subjects of the same category — and a person decides. This comes from the timeline
read filtered by category (section 12), not from a separate suggestion feature. Automatic
picking comes in phase 3, and only from a pool the user chose.

### Phase 2 — hours and calendar views

**Reservations in minutes.** The user gives a start time and a duration in minutes; the end is
computed, as for days. Conflicts compare instants instead of days. Moving to hours needs no data
change, because dates are stored to the second from phase 1 (section 18).

**Working hours.** A reservation outside the hours a subject works warns, the same way a conflict
with unavailability does. The hours come from the availability already defined in `staff` and
`resources` and read from `planner` — the module defines no hours of its own (section 18).

**Buffers between reservations** — a gap a subject needs after one reservation before the next.

**Hourly scale on the timeline**, and a **calendar view** — day, week, month and agenda for one
subject or one target (section 11).

**Second participant on the screen.** The contract has carried it since phase 1.

**Confirming warnings.** A third conflict mode, `confirm`: a write with warnings goes through only
when a user with its own permission confirms the exact warnings the server computed and gives a
reason; the reason is stored on the reservation (section 9).

### Phase 3 — services and pools

**A service is a product from `catalog`.** It says how long it takes, which roles of people it
needs and which types of resources. A reservation holds zero or more services, as lines run one
after another in its window; it takes everything they need at once — a dentist, an assistant and a
surgery — and is free only when every one of them is free (section 16). Services can also be
defined in code by a product module and seeded into each organization (section 16).

**Pools instead of concrete subjects.** A participant can be "any dentist" or "any surgery"
instead of one named subject. Roles come from `staff`, resource types from `resources`. The
module picks a free subject from the pool by round robin; the user can still pick one by hand
(section 17).

**Price.** Each service line carries its price from the catalog pricing and the reservation the
total, so a visit can be charged.

**Definition of a day.** A day can run between other hours than midnight to midnight — for
example 15:00 to 11:00 for hotel nights. A room is then a resource, booked by name or from a pool
(section 18).

### Phase 4 — self-service booking

**Public booking pages**, created the way payment links are: a page per service where a customer
picks a slot without logging in (section 19).

**Confirmation.** A reservation made by a customer waits for staff to confirm it; one made by
staff needs no confirmation.

**Payment** through the existing `checkout` module, on confirmation.

### Not planned in any phase

Nobody needs these yet. The data model leaves room for them, so adding them later does not need
a rebuild.

**A rules engine** — configuring conditions and actions per client, without code.

**Qualification matching** — checking whether a subject meets the target's requirements, beyond
the role a pool asks for. Not built in; a product narrows a pool with the requirement's allowed
subjects (section 16) or adds a write check (section 20).

**Cascading moves** — moving one reservation does not move the chain of the next ones.

**Capacity** — one thing taking several reservations at once, up to a limit of seats. A room is
taken by the first reservation, and every next one is a conflict.

**Calendar exceptions for a single subject or target** — one working calendar per organization.
Hours per subject come in phase 2 from `planner`, not from the working calendar.

### User stories and acceptance criteria

Roles: the **dispatcher** plans reservations (`bookings.manage_bookings`); the **viewer** only looks
(`bookings.view`); the **administrator** sets the module up (`bookings.manage_settings`); the
**receptionist** books services for customers (phases 2–4, the same features as the dispatcher);
the **customer** books on a public page without an account (phase 4); the **module author**
builds a product on the module (section 20).

Rules shared by every story below:

- every date is shown in the zone of its owner — a reservation in its target's zone, a window in
  its subject's — with the zone named next to it when the viewer's zone differs (section 8),
- a user without the feature for an action does not see its control; a direct call is refused
  with 403,
- a write made on a record that changed since it was opened shows the platform's conflict bar and
  writes nothing,
- every write on the timeline can be undone from the message that confirms it (section 12),
- every dialog submits with Cmd/Ctrl+Enter and closes with Escape; a dialog with unsaved changes
  asks before closing,
- every list and the timeline have an empty state that says what to do next, a loading state and
  an error state with a retry,
- a refused write says why — the conflict with its other side, the invalid transition, the missing
  settings — never only "could not save".

#### Phase 1 — Epic A: set the module up

**US-A1** As an administrator, I want to set the company's working calendar and time zone, so that
durations and day boundaries match how the company works.
- the screen saves section by section; the zone comes first, and the other sections stay locked
  until it is saved; defaults are shown until the first save, and nothing is written before it,
- a zone outside the standard list or a bare offset is refused with a field error,
- at least one weekday stays a working day,
- changing the organization's zone later changes only the default for new targets and subjects;
  the screen says that existing ones keep their own zones (7.5),
- a new holiday does not move bars already on the timeline.

**US-A2** As an administrator, I want to choose whether a double booking warns or blocks, for the
whole company and for chosen categories, so that doctors cannot be double-booked while equipment only
warns.
- the default mode is `advisory`; an exception per category overrides it,
- a reservation with participants from several categories follows the strictest mode,
- the new policy applies from the next write.

**US-A3** As an administrator, I want to set how many working days ahead to be warned about an
unplaced reservation, so that a coverage gap is seen in time.
- the threshold is a whole number of working days from 0 to 250; 0 warns only on the day itself,
- the new threshold applies from the next scan.

#### Phase 1 — Epic B: keep the lists of what can be reserved and for whom

**US-B1** As a dispatcher, I want to add a new excavator or a new doctor from the module, so that I
do not have to leave it to register them.
- the choice of kind — person or thing — decides the registry; the form asks the name, the
  category and the zone; the record is created in `staff` or `resources` and our row after it,
- without the registry's own create permission the option is not offered,
- if our row fails after the registry record was created, the error names that record and offers
  "add existing"; submitting again does not create a second record (section 6).

**US-B2** As a dispatcher, I want to add equipment or people that already exist in the registries,
so that a company that had them before the module does not retype anything.
- the list shows only records not yet on our list, paged, with a search box; inactive records are
  marked and can be attached,
- adding the same record twice is refused; re-adding a removed one restores its old row and its
  history.

**US-B5** As a dispatcher, I want to take a subject out of use instead of deleting it, so that its
history stays and it gets no new reservations.
- a subject not in use is refused in any new write with `subject_inactive`,
- its open reservations stay on the timeline until moved; its row is shown only while it has a bar
  in the range.

**US-B3** As an administrator, I want to group subjects into categories with an icon and a colour, so
that the timeline rows are easy to scan.
- a category in use cannot be deleted; the message says how many subjects use it, or that a
  policy exception names it,
- a subject whose provider module is disabled stays visible, read-only, marked "unavailability
  unknown".

**US-B4** As a dispatcher, I want to keep targets — a site, a customer — as permanent entries,
a person always linked to their record in `customers`, so that every new reservation attaches to
the same history.
- a target is picked from the list with a search box; it cannot be typed in on the reservation form,
- a target that is a person is picked from `customers` or created there, and takes its name from
  that record; a target that is not a person — a site — may stay unlinked or be linked to a
  company; a linked target shows the customer's name with a link to their card,
- a target with open reservations cannot be deleted; the message gives their count.

#### Phase 1 — Epic C: plan reservations

**US-C1** As a dispatcher, I want to create a reservation with its duration and expected start and
either put it on the timeline or save it for later, so that I can record a commitment before I know
its dates.
- the end is computed from the start date, the duration and the working calendar; 2.5 days take
  three working days,
- "save for later" creates an unplaced reservation that appears in the unplaced list,
- the conflicts of the new reservation are shown before saving and returned after saving,
- under `reject` a double booking is refused with the other reservation named, and nothing is
  written,
- submitting twice gives one reservation (section 4).

**US-C2** As a dispatcher, I want to rearrange several bars in an edit mode and save them together,
so that I can try a plan before others see it.
- "Edit" switches the timeline to a draft: dragging the middle of a bar moves it, dragging an edge
  changes its length; changed bars are marked; nothing is written yet and others do not see it,
- while dragging, the conflict at the new place is shown before the drop, computed in the browser
  by the same engine as the server,
- a move keeps the duration and recomputes the end; a resize changes the duration in steps of half
  a day,
- "Save" sends all changes as one command and one undo entry; under `reject` a refused one stays marked
  in the draft with the refusal, the others are saved; "Discard" drops the draft, and leaving with
  unsaved changes asks first,
- a viewer has no "Edit".

**US-C3** As a dispatcher, I want to take a placed reservation off the timeline when its date falls
through, so that it waits in the unplaced list instead of holding a wrong slot.
- "Unplace" clears its dates and keeps its duration and expected start; it is refused for a closed
  reservation,
- the slot is freed at once, and the coverage warning counts again from the expected start.

**US-C4** As a dispatcher, I want to place an unplaced reservation from the list onto a subject's
row, so that a commitment gets its dates.
- dropping it on a row and a day places it there and clears its coverage warning,
- its notification of a coverage gap disappears when the target has no other unplaced reservation
  inside the threshold.

**US-C5** As a dispatcher, I want to close a reservation as completed, cancelled or no-show, and to
undo a mistaken close, so that the timeline shows what really happened.
- only the transitions of 7.1 are offered; any other is refused with a clear message,
- closing frees the slot at once; reopening a completed or no-show reservation is checked like a
  new placement and can be refused under `reject`, and in every mode by a `blocking` product
  source (section 20),
- a cancel can be undone by the user who made it, from the message that confirms it or from the
  audit log, or by an administrator; otherwise cancelled is final, has no "Reopen", and the screen
  says that a restart is a new reservation.

**US-C6** As a dispatcher, I want to see the whole reservation — target, subject, dates, status,
note and its conflicts with the other side — in one card, so that I can decide without opening
anything else.
- the card opens from a bar, from the unplaced list and from a notification,
- each conflict names its kind and what it collides with,
- the card offers only the actions the user's features allow.

**US-C7** As a dispatcher, I want to enter an inspection or a breakdown of a subject from the module,
so that I do not leave the timeline to block a machine.
- the window is written to `planner`; without `planner`'s right to manage availability the form is
  not offered,
- after the save the conflicts the window creates are shown at once,
- the window shows the reason picked in the form on the timeline, once the maintainer accepts how
  it is kept (section 21); until then, and for a leave, it shows "Unavailable".

#### Phase 1 — Epic D: see what is busy and what needs attention

**US-D1** As a dispatcher, I want a timeline with one row per subject, reservations as bars and
free days and unavailability in the background, so that I see the whole picture at once.
- it opens on two days back and a week in total; the range can be set up to 366 days and reset;
  rows are paged,
- a reservation with two participants is a bar in each row and moves as one,
- the view refreshes by itself when someone else changes a reservation,
- the timeline library loads only on this screen,
- unavailability is drawn only for a user who may read planner's schedules and the subject's
  registry (`planner.view` and `staff.view` or `resources.view`).

**US-D2** As a dispatcher, I want to filter the timeline by category, to only rows with a conflict,
and to hide unavailable subjects, so that I find a free excavator or the morning's problems fast.
- the category filter shows all subjects of that category, with and without bars, so a free one is
  visible,
- "only conflicts" leaves only rows with at least one conflict,
- "hide unavailable" drops subjects with an unavailability window in the range; it is offered only
  to a user who sees unavailability (US-D1).

**US-D3** As a dispatcher, I want a list of unplaced reservations with how many working days are
left, so that I see what is close to its start without a slot.
- each item says "in N days" or "overdue", counted from today in the target's zone; the count
  changes without a reload,
- the list is paged and sorted by the days left.

**US-D4** As a dispatcher, I want a notification when a conflict appears or a coverage gap comes
close, and to have it go away when the problem is gone, so that my list holds only what is still
true.
- two conflicts of the same subject merge into one notification; gaps merge by target,
- a dismissed notification does not come back the next morning,
- a notification disappears for everyone once the conflict or the gap is gone, by a write or by
  the scan,
- only holders of `bookings.manage_bookings` in the organization get them.

**US-D5** As a viewer, I want to see the timeline, the lists and the cards without being able to
change them, so that I can follow the plan safely.
- no write control is shown; dragging does nothing,
- notifications are not sent to viewers.

#### Phase 1 — Epic E: build on the module

**US-E1** As a module author, I want to add fields, columns, panels and checks to the module's
screens and writes without forking it, so that my product fits its business.
- every form, table and screen of phase 1 is a declared extension host and appears in the generated
  catalog,
- a product rule on a mutation guard, a command interceptor or a "before" lifecycle event can
  refuse a write with its own message,
- an occupancy source registered by a module, or a set of sources an application builds through
  `overrides.di` in `modules.ts`, decides the write and shows in the conflict read; a `blocking`
  source refuses in every mode, a `warning` one warns (section 20),
- a replaced reservation bar or card renders in place of the built-in one.

**US-E2** As a module author, I want to ask which subjects are busy in a range, so that my module
can plan around reservations without its own copy.
- the occupancy service answers in bulk, open reservations only, at most 366 days,
- another organization's reservations are never returned.

#### Phase 2 — Epic F: hours and calendars

**US-F1** As a receptionist, I want to book a visit in minutes at a given hour, so that a ninety-minute
visit takes exactly that.
- the end is start plus minutes, also on a free day,
- two visits on one day conflict only when their hours overlap.

**US-F2** As a receptionist, I want a warning when I book outside the hours a doctor works, so that
I do not promise a slot nobody covers.
- the warning names the hours; a subject with no hours defined is not checked, and the screen
  says so once.

**US-F3** As a receptionist, I want a day, week, month and agenda view of one doctor or one
customer, so that I see their schedule the way a calendar shows it.
- entries sit on their targets' days, also for a viewer in another zone,
- moving an entry works as on the timeline.

**US-F4** As an administrator, I want the mode "confirm warnings", so that a booking with any
warning needs a deliberate decision with a reason.
- the write stops with the list; a user with `bookings.override_conflict` confirms it with a reason,
- if the list changed in the meantime, the new list is shown and nothing is written.

**US-F5** As a dispatcher, I want to add a second participant with a role, so that a visit takes a
doctor and a room together.
- the reservation conflicts if any participant does; cancelling frees all of them.

#### Phase 3 — Epic G: services

**US-G1** As an administrator, I want to make a catalog product bookable by giving it a duration,
a price basis and the people and things it needs, so that staff book the service, not its parts.
- the section is edited on the product screen; a product without it is not bookable.

**US-G5** As a receptionist, I want one visit to hold several services — a check-up and a
cleaning — so that the patient has one appointment with one price.
- the lines run one after another in one window; the duration is their sum and the total the sum of
  their prices,
- what the lines need is merged: one dentist for both, not two,
- removing a line shortens the visit by that line and drops the people only it needed.

**US-G6** As the author of a product module, I want to define my services in code and have them
seeded into each organization, so that a new clinic starts with its services ready.
- a new tenant's organization gets them at setup, an existing one on `mercato seed:defaults`, and
  an organization added later when the module subscribes to its creation,
- seeding twice creates nothing twice,
- a service an administrator made, changed or removed is left as the administrator left it.

**US-G2** As a receptionist, I want to book a service and let the module pick a free dentist and a
free surgery, so that I do not search for them by hand.
- every requirement is filled by a different free member, picked by round robin,
- I can still pick a member by hand,
- when a requirement has no free member, the message names it and nothing is written.

**US-G3** As a receptionist, I want the first free dates for a service, so that I can offer the
customer a slot on the phone.
- only starts where every requirement is free are listed, on the grid, within ninety days.

**US-G4** As an administrator of a hotel, I want nights that run from 15:00 to 11:00, so that a room is free for
cleaning between guests.
- three nights from 1 June end on 4 June at 11:00; the next guest can arrive at 15:00.

#### Phase 4 — Epic H: self-service booking

**US-H1** As an administrator, I want to create a booking page with its services and rules and get
its link, so that customers can book without calling.
- the page has the settings of section 19 with their defaults; an inactive page takes no requests.

**US-H2** As a customer, I want to pick a service, optionally a person, and a free slot, and leave
my details, so that I can book in a minute.
- only really free slots are shown; when the schedules cannot be read, none are shown and the page
  says to call,
- a slot taken a second earlier gives "this slot was just taken" and other slots,
- after sending I see that the request waits for confirmation.

**US-H3** As a receptionist, I want to confirm or decline a request and decide which customer it
belongs to, so that bookings land in the right history.
- the confirmation shows the people matching the e-mail or the phone; I link one or create a new
  one,
- confirming sends the customer an e-mail with the details, and a payment link when the page asks
  for payment.

**US-H4** As a customer, I want to know when my request is not confirmed in time, so that I can
book elsewhere.
- a request expires after the page's time, frees the slot and sends me an e-mail.

## 5. What the module stands on

The module does not build everything from scratch. It adds a reservations layer on top of what
Open Mercato already has.

**`resources` — registry of things.** Equipment, rooms, vehicles. We do not write our own
registry. Required.

**`planner` — unavailability.** One table of rules for all subjects, told apart by a type column:
`member` (a team member — our kind `person`), `resource`, or `ruleset` (a schedule). Required —
and it comes anyway together with `resources`, which needs it.

**`staff` — registry of people. Optional, and soft.** Besides the registry of people it gives two
things. An approved leave request becomes unavailability in `planner` by itself, so a doctor on
leave disappears from the available ones with no work on our side. And it gives the access service
without which `planner` refuses every rule write: planner's check asks for it, only `staff`
registers it, and without it planner answers 403 `staff_module_not_loaded` — even for an excavator
inspection.

The module still does not declare `staff` as a requirement. `staff` is optional and slated to leave
`packages/core` for its own package; its guide says core modules must not depend on it directly, and
a hard requirement would stop the application from building once it moves. So the dependency is
soft, the way the platform couples to an optional peer:

- the `staff` provider plugin reads team members through the platform's query engine, by the
  entity's string id, after checking that `staff` is enabled and that the user holds `staff.view`
  (section 6). It imports nothing from `staff` and is not registered when it is not enabled. The module adds no service, route or file to `staff`; the
  one change in `staff` is preparation pull request 1b's (below),
- without `staff`, the module works for things only: people are not offered, the
  unavailability form is hidden, and the timeline marks unavailability of existing person rows as
  unknown. Planner's 403 is planner's documented degradation; the module does not paper over it.

Who has the right to write unavailability is a separate question of permissions (section 10).

**`events` and `notifications` — notifications.** The module only announces that something
happened. Delivery is done by the existing infrastructure.

**`scheduler` — job scheduler. Optional, and soft.** It starts the hourly scan: the scan looks for
reservations that are running out of time and computes conflicts with unavailability windows that
announced themselves with no event — from planner's editors and from our own form (section 9). The module registers **one system-scope entry** — no tenant, a
fixed UUID — from its `seedDefaults` hook, and only when the scheduler service is in the container,
the way `customer_accounts` does. `seedDefaults` runs once per tenant; the scheduler upserts by
the id, so every run after the first touches the same row. Only a system entry lets the worker walk
every organization, and it does not count against the scheduler's per-tenant limit. Without the
scheduler the hourly tick never comes, and
everything that rides it stops:

```
coverage warnings and their notifications            phase 1
notifications of conflicts with windows that send no event   phase 1 — HR leaves still come
                                                     through the planner subscriber
removal of notifications that are no longer true     phase 1 — writes still remove theirs
the expiry safety net for page requests              phase 4 — the delayed jobs still run
the safety net for clearing contact details          phase 4 — the delayed jobs still run
```

One clean-up does not ride the tick: expired idempotency keys of an organization that no longer
writes are deleted by the platform's operational retention schedule, which the module declares and
registers (section 14). It needs the scheduler too; without it inserts still delete their
organization's expired keys, and lookups ignore them.

The screens still compute everything on read, and the settings screen says the scan is off.
Nothing that protects personal data or decides a write rides the tick alone: an
idempotency key expires on lookup (section 4), and expiry and clearing of page requests run as
delayed jobs (section 19). The job queue itself is a platform library,
not a module — it needs no enabling and no declaration.

Permissions, dictionaries, search and the audit log come from the platform.

More modules are optional — one in phase 1, the rest in later phases. When one is disabled, only
the feature built on it is off, and the rest of the module works.

**`customers`** — the person or company a target can be linked to (phase 1, section 7.4).

**`catalog`** — services and their prices (phase 3, section 16).

**`checkout`** — payment links for confirmed requests (phase 4, section 19).

**`customer_accounts`** — the optional customer login on public pages (phase 4, section 19).

### All dependencies in one place

This table is the one list; section 14 refers to it.

| Module | Kind | Declared how | What breaks without it |
|---|---|---|---|
| `resources` | required | declared directly | nothing to reserve |
| `planner` | required | declared directly; `resources` requires it too | no unavailability |
| `staff` | optional, soft | `optionalRequires`; its entities read through the query engine behind a module check; never in `requires` | no people; planner refuses rule writes, so the unavailability form is hidden |
| `scheduler` | optional, soft | `optionalRequires`; its service resolved when present | no hourly scan, so none of the jobs listed above (5) |
| `events`, `notifications` | platform | present in every application; declared as the coupling check asks (below) | — |
| job queue | platform library | not a module, no declaration | — |
| `customers` | optional, phase 1 | `optionalRequires`; soft dependency, resolved when present | no person target can be created; existing ones stay bookable, their link stored and not shown (7.4) |
| `catalog` | optional, phase 3 | soft dependency | no services, no prices |
| `checkout` | optional, phase 4 | soft dependency | public pages without payment |
| `customer_accounts` | optional, phase 4 | soft dependency | public pages without customer login |

The module lives in its own package, `@open-mercato/bookings` (section 14), so "declared directly"
means both a module requirement and a dependency in that package's `package.json`. While
`resources` and `planner` are in `packages/core`, the package depends on `@open-mercato/core` for
them. Once the core modularization specification moves them out as `@open-mercato/resources` and
`@open-mercato/planner`, the package depends on those packages instead and imports nothing from
their old `@open-mercato/core/modules/...` paths. Which modules are required and which are optional
does not change.

"Declared" has a checked meaning on `main` since #11257. `yarn check:module-coupling --fail` runs
in CI and reports every reference from one module to another — an import, a DI key, a feature id,
an API or page path — whose target is neither in the module's `requires` nor in its
`optionalRequires`; only `auth`, `directory` and `api_keys` are exempt. An optional module is
listed in `optionalRequires` ("module ids that add capabilities when enabled and are safe to
omit"), with an English label under `bookings.optionalRequires.<id>` and a module guard at each
reference. Earlier versions of this table said `staff` is "never declared"; that would fail the
check. The module declares every module it references, one way or the other, and adds no entry to
the check's baseline (`.ai/module-coupling-baseline.json`). Listing a module in `optionalRequires`
does not make it required; only `requires` does.

### What we must add to `planner`

Writing unavailability works fully today: `staff` creates rules by itself when a leave request is
approved. Reading is missing — `planner` exposes nothing that answers the question "when is this
subject unavailable". The only public function computes the opposite — when a subject is
available — and for equipment with no work schedule it returns nothing.

So the contribution adds one exported pure function to `planner/lib/`: "turn these rules into the
unavailability windows of these subjects in this date range". The change is additive only — it
touches no data, changes no behaviour of existing screens or callers, adds no method to the
availability service and gives planner no database access it does not have.

This is the shape the maintainer's review of 17 December 2026 chose (pkarw,
[review of #12970](https://github.com/open-mercato/open-mercato/pull/12970#pullrequestreview-6392200699)):
"export the pure unavailability expansion function in `planner/lib/` (using Decision 2's
precedence) and keep `PlannerAvailabilityService` pure/DB-free, letting providers load
`planner:planner_availability_rule` via `QueryEngine`". The version sent for that review proposed a
method on the service, `getUnavailabilityWindows`, that read the rules itself. The review kept that
method only for one case — "if transactional reads under caller `em` advisory locks strictly cannot
use `QueryEngine`". That case was checked against the code and does not arise (below), so the
method is dropped.

#### The function

```ts
// packages/core/src/modules/planner/lib/unavailabilityWindows.ts

export type PlannerUnavailabilityRule = {
  id: string
  subjectType: string              // as stored on the rule: 'member', 'resource' or 'ruleset'
  subjectId: string
  kind: 'availability' | 'unavailability'
  rrule: string
  exdates: string[]
  timezone: string                 // as stored; resolved inside the function, returned as stored
}

export type PlannerUnavailabilitySubject = {
  subjectType: string              // an open string, not a closed list
  subjectId: string
  ruleSetId?: string | null        // the schedule assigned to the subject, if it has one
}

export type PlannerUnavailabilityWindow = {
  subjectType: string
  subjectId: string
  start: Date
  end: Date
  timezone: string                 // the rule's zone, as stored
  ruleId: string
  source: 'subject' | 'ruleset'    // where the rule hangs
}

export function expandUnavailabilityWindows(params: {
  range: AvailabilityRange         // half-open: start inclusive, end exclusive
  subjects: PlannerUnavailabilitySubject[]
  rules: PlannerUnavailabilityRule[]
}): PlannerUnavailabilityWindow[]
```

- **Names.** The file, the function and the three types are named here so that the names are part
  of what the maintainers accept. `AvailabilityRange` is the type `planner/lib/availabilityMerge.ts`
  already exports.
- **Pure.** No service, no container, no entity manager, no clock: the same rules and range give
  the same windows. `PlannerAvailabilityService`, its one method and its registrar are not
  touched.
- **Subjects.** A type, an identifier, and — if the subject has one — the identifier of its
  assigned schedule. Why the caller passes the schedule: a rule can hang in two places, on the
  subject itself or on a schedule. Which schedule a subject has is known only by its registry
  (`resources` for equipment, `staff` for people), and those modules sit **above** planner —
  planner cannot reach into them, and the schedule column in those registries is a bare identifier
  with no relation to join through. So the provider plugin (section 6) reads the schedule from its
  own registry and passes it, and planner decides the precedence. Skipping schedules would mean an
  inspection entered on a schedule is invisible to us.
- **`subjectType` is a string.** The review asked that the contract does not lock future kinds of
  schedulable subject out. A subject's own rules are the rules with its type and identifier; its
  schedule's rules are the rules of type `ruleset` whose identifier is its `ruleSetId`. A rule that
  belongs to no subject asked about is ignored.
- **What comes back.** Flat windows, neither clipped nor merged: one window per
  occurrence of one rule that overlaps the range, sorted by subject and start. The window carries
  the rule's zone exactly as stored, and section 8 decides whether that zone is used. The conflict engine does not know whether a window came from a recurring
  rule, from a schedule or from a leave.
- **The zone of the expansion.** Inside, the function resolves each rule's zone exactly as
  planner's merge does with `respectTimezone: true`, the option `staff` uses: an empty zone means
  UTC, and an unresolvable one falls back to UTC through planner's `resolveTimeZone`
  (`availabilityTimezone.ts:13-16`). Planner still accepts such a zone on write, with a warning,
  so a stored bad zone gives windows in UTC, as `staff` gives them today, and never an error.
- **What "one-off" means.** What planner's parser calls one: `FREQ=DAILY;COUNT=1`.
  `FREQ=WEEKLY;COUNT=1` is a repeating rule, as in planner. A rule the parser cannot read — no
  `DTSTART`, no `DURATION`, another frequency — gives no window and no error, as planner drops it
  (`availabilityMerge.ts:57-84`).
- **One parser.** Pull request 1a exports planner's existing `parseRrule` and
  `shouldExcludeOccurrence` from `availabilityMerge.ts`, bodies unchanged, and the function uses
  them. Their quirks are then planner's own, not a copy to keep in step: `DTSTART` read as UTC
  with or without `Z`, `DURATION` in hours and minutes with a one-minute minimum, a date-only
  excluded date matched on the day of the rule's zone.
- **No reason.** The rule type has no reason and no note, so the function cannot return one, and
  the read below does not select those columns. Phase 1 shows the dates of a window and nothing
  else (decision 1c of section 21, answered by the review: "dates only, no `reason` in Phase 1").
  The review's ground: returning the reason of an HR leave to holders of `planner.view` is looser
  than `staff`'s own rule, and telling a leave's mirror rule from another rule would tie this
  module to `staff` internals. A later phase that wants reasons adds an optional field and its own
  access rule, in its own specification.
- **Stable once released.** The import path and the signature become contract surfaces under
  `BACKWARD_COMPATIBILITY.md`; later changes are optional fields only.

#### Who reads the rules: the caller, through the query engine

Planner reads nothing for us. The caller loads the rules and hands them to the function. In this
module one internal loader does that for both built-in plugins that have schedules, `resources` and
`staff` (section 6), so the scoping is written once:

```
entity     'planner:planner_availability_rule', by its string id — no import of planner's entity
fields     id, subject_type, subject_id, kind, rrule, exdates, timezone — no reason, no note
filter     the subjects' own rules (their type, identifiers in a list) or the rules of type
           `ruleset` for the schedules they passed; subjects in chunks of 500
scope      tenantId and organizationId on every call; soft-deleted rules excluded, which is the
           engine's default
paging     sorted by id, 100 rows a page, until the pages run out
```

A schedule id that belongs to another organization matches no rule; it is not an error. The engine does not apply planner's access rules by itself, so the module does. Windows are
returned only to a user with **window access**: `bookings.view`, `planner.view`, and the view
feature of the subject's registry that its provider declares (section 6) — `staff.view` for people,
`resources.view` for equipment. `planner.view` is the product decision of 18 December 2026 (P9 of
section 21), confirmed on 21 December (P18); the registry's feature is the pair the visit example checks
(`visitAvailability.ts:133`: `['staff.view', 'planner.view']` for a member,
`['resources.view', 'planner.view']` for a resource), which section 6 already requires for listing
a registry's records. The module differs from the example on purpose in one way:

- **Whose write is checked.** The example checks a visit's subjects only for an actor who holds
  the pair and refuses anyone else with 403 (`visitAvailabilityGuard.ts:157-163`). This module
  checks every write against every window, whoever makes it (section 9): a conflict is a fact of
  the schedule, not of the user, and a dispatcher without planner's feature must not book a
  doctor's day off under `reject`. What such a user is told is cut down to the fact, without dates
  (section 12).

An answer that is not known is handled as the example handles it. The example refuses with 503
when it cannot read the windows (`visitAvailabilityGuard.ts:157-163`). Under `reject` this module
refuses such a write with 503 `unavailability_unknown` too, for the time the write adds, as it
refuses a known window (P6); under `advisory` the write passes and its answer carries a conflict
marked `unknown` (section 9). This is the product decision of 21 December 2026 (P17 of section 21).

The write of a rule stays under planner's own permission (section 10).

**Under the locks.** A reservation write asks for windows inside its transaction, under its locks,
after the flush (section 9). What the review asked us to check is whether that read can go through
the query engine. On `main` at `2982fa536a`:

- `QueryEngine.query(entity, opts)` takes no entity manager and no transaction per call
  (`packages/shared/src/lib/query/types.ts`). An engine is bound to one entity manager when it is
  built and runs its statements on that manager's connection
  (`packages/shared/src/lib/query/engine.ts`). The engine in the container is built on the
  request's entity manager; a command's transaction lives on a fork of it
  (`packages/shared/src/lib/commands/flush.ts`). So the container's engine, called from inside a
  write, would read on a second connection while the first holds the locks.
- An engine can be built on the transaction's entity manager, and then its reads run in that
  transaction. `main` already does exactly this: the visit example takes transaction-scoped
  advisory locks per subject and then builds `new BasicQueryEngine(em, …)` on the same entity
  manager, and reads `planner:planner_availability_rule` through it
  (`apps/mercato/src/modules/example/lib/visitBookingSerialization.ts`, `visitAvailability.ts`);
  `packages/shared/src/lib/query/__tests__/engine.trx.test.ts` covers the engine inside a
  transaction.
- The engine reads the entity's own table, live. It joins the search index only when custom
  fields are asked for; the loader asks for base columns only, and planner declares no custom
  fields on its rules. So a rule committed a moment ago is seen.
- Reading planner's rules inside our transaction promises nothing about them anyway. Planner's
  writers do not take this module's locks, and section 9 already says so: "The unavailability
  windows themselves come from planner, outside our locks — a window written a moment later is
  caught by the next read or the scan." Under `reject` a window refuses the write that reads it;
  a window written a moment later is refused by nobody, because planner's write does not pass
  through this module (section 9). The
  earlier proposal passed the caller's entity manager for one reason only: so that no second
  pooled connection is taken while the locks are held.

So the answer is yes, and nothing in sections 9 and 12 is weakened. The loader takes an engine
from its caller: on a write, the module's write path builds one on the transaction's entity
manager, the way the example does, and puts it in the question to the occupancy sources next to
that entity manager (section 20); on a read outside a transaction the question carries the
container's engine.

What this shape costs, stated so that it is a known price:

- the rules arrive in pages of 100 instead of one statement, and a leave is one rule per day, so a
  timeline of fifty people with a few weeks of leave each is some tens of small reads, not one;
  the loader reads only the subjects on the page shown (section 12),
- every caller that reads planner's rules must know their scoping and soft-delete rules; in this
  module that is one loader, and a third-party provider whose subjects have planner rules writes
  the same five lines. The earlier objection that such a provider "cannot answer at all" was wrong:
  the engine takes the entity's string id, and the example reads planner's rules that way without
  importing anything from planner.

#### Precedence between the subject's rules and the schedule's

Settled by the review of 17 December 2026: "**Decision 2:** **Proposal**". The rule and why it is
the right one stay written here, because the function implements it.

Version 4.3 of this document said: the subject's own rules when it has any, otherwise the
schedule's. That is how planner's availability editor decides what to show
(`AvailabilityRulesEditor.tsx`: the schedule is used only while the subject has no rule of its
own). As a rule for reading unavailability it is wrong, and the mistake is easy to reach:

- an approved leave writes `unavailability` rules **on the team member**
  (`staff/commands/leave-requests.ts`), so a person with one day of leave would lose every
  unavailability window of their schedule for the whole range;
- our own form writes its one-off rule on the subject too (section 10), so an inspection entered
  for an excavator would switch off the maintenance days of the excavator's schedule.

`staff` already solved this for its availability calendar (`staff/lib/availabilityWindows.ts`): it
lets only an own **availability** rule replace the schedule, and it always applies the member's own
unavailability rules. The function uses the same rule:

1. A subject's own `unavailability` rules always produce windows.
2. The schedule's `unavailability` rules produce windows too, unless the subject has at least one
   own rule of kind `availability`. A subject with its own availability rules has replaced the
   schedule — that is what "customise" does in planner's editor, which copies the schedule's rules
   onto the subject — and then the schedule contributes nothing.
3. A subject with no schedule and no own rules gives no windows.

```
subject's own rules                      schedule assigned   windows come from
none                                     yes                 the schedule
unavailability only (a leave, our form)  yes                 the subject AND the schedule
at least one availability rule           yes                 the subject only
any                                      no                  the subject only
```

One known difference from the editor remains: for a subject that has only its own unavailability
rules, the editor shows those rules and not the schedule, while the function and `staff` apply
both. The function states what blocks the subject; the editor states what is being edited.

#### One-off rules, and rules written before #8110

The second thing the function does differently from the public availability function: it turns
one-off rules into windows. An approved leave is exactly a set of one-off rules, one per day, and
the public function never turns them into windows — it diverts one-off rules into override days
and expands only repeating ones — so through it a person on leave gives no window at all. Until #13068 planner's branch for one-off rules snapped the window to one calendar day of the
rule's zone; since #13068 it keeps the stored start and duration — the information section 8
needs to place the window on the right day, and the only thing that tells a three-day inspection
from a one-day one. The function expands a one-off rule the same way, start plus duration, with
its excluded dates honoured. That branch is not exported, and the availability function still
diverts one-off unavailability into override days, so the function has its own path for one-off
rules — built on planner's parser and exclusion helper, which 1a exports, not on a copy — and
leaves the availability function alone.

Repeating rules reuse planner's existing expansion with `respectTimezone: true`, and with the
weekly-template option for a schedule's rules, exactly as `staff` calls it today.

Rules written before #8110 need no special path, and the review confirmed it ("**Decision 4:**
**Proposal**"). Planner did not re-anchor them: its upgrade note says such rows "stay offset from
newly written rows until they are replaced". The function follows that decision — it expands every
rule from the instant that is stored, whatever anchored it, and returns the declared zone next to
it. Telling an old anchor from a new one is the job of the day-of-window rule in section 8, which
tries the declared zone first and then the subject's, UTC and the organization's. The function
never rewrites a rule and adds no "legacy" flag to its result.

#### Relation to the calculation `staff` already has

The availability service is no longer unused. Since #10386 `staff` calls it from
`GET /api/staff/availability/windows`, which feeds the staff rows of the CRM calendar, and
`staff/lib/availabilityWindows.ts` builds a person's unavailability on top of it. So there would be
two places that turn the same rules into "this person is unavailable". The review of 17 December
2026 prefers one: "Prefer **Option B** in a small prep PR (move `staff/lib/availabilityWindows.ts`
onto the shared pure expansion function so the platform keeps one unavailability calculation)."
This section describes that option as the plan and keeps the other option, because the same review
also says the people plugins keep "`staff` untouched in Phase 1" — the first question section 21
asks the maintainer.

**What #13068 changed.** Version 4.5 was written on `main` at `2982fa536a`. Then #13068 (merged on
18 December 2026; this version is rebased onto `4139028d1f`, after it) changed planner's
`getMergedAvailabilityWindows`: a one-off rule now expands to its stored start and duration, and
its excluded dates are honoured (`planner/lib/availabilityMerge.ts:143-148`, `:225-259`). `staff`
expands each unavailability rule through that function, flipped to `availability`
(`staff/lib/availabilityWindows.ts:114-136`), so the change of values version 4.5 attributed to
preparation pull request 1b is already on `main`, with its own test in `staff`
(`availabilityWindows.test.ts`, "reports a timed date-specific unavailability for its own hours
only"). What `staff` computes now, read on `main` at `4139028d1f`:

```
                                planner's new function          staff/lib/availabilityWindows.ts
subjects                        any type with rules             members only
precedence                      as above                        the same
repeating unavailability rule   rule's hours, rule's zone       the same (same planner code)
one-off unavailability rule     stored start plus duration;     the same since #13068, through
                                excluded dates honoured         planner's merge
leave                           the mirror rules HR wrote,      read from the leave request itself;
                                as one-off windows              mirror rules that match an approved
                                                                request are dropped
pending leave, outside working  not returned                    returned (`tentative`, and
hours                                                           `unavailable` outside hours)
shape                           flat, unclipped, unmerged       clipped to the range, leave
                                                                subtracted, merged per kind
reason                          none                            gated by the route, per kind
```

One effect stays in `staff` and is not the function's: for a member with hours of their own,
planner's merge treats a day with a one-off unavailability rule as an override day and drops that
day's working hours (`availabilityMerge.ts:225-247`), so `staff` reports the rest of that working
day as `unavailable` outside hours. The function returns only the rule's own window; for the days
of phase 1 the two give the same conflict, and phase 2, which books in hours, decides this when it
specifies working hours (section 18).

**Option B — `staff` moves to the shared function, in pull request 1b (the plan).** Only one piece
of `staff` can move: `expandExplicitRules`. It calls `expandUnavailabilityWindows` instead of
passing each rule, flipped to `availability`, through planner's availability function. Everything
else stays in `staff`, because it needs HR data planner must not read or is the route's own shape:
leave and pending leave from the leave requests, dropping the mirror rules of an approved leave
before the expansion, subtracting leave, "outside working hours", clipping, merging, ordering, and
the reason gates of the route.

What it changes in `GET /api/staff/availability/windows`: after #13068, no value we know of. Both
paths expand a one-off rule as stored and honour its excluded dates, and repeating rules go through
the same planner code. So 1b is a refactor. Its point is the one the review names — "the platform
keeps one unavailability calculation" — and one more: `staff` stops relying on how planner's
availability function treats a single rule flipped to `availability`, which is internal behaviour
of that function and is exactly what #13068 changed under it. 1b proves "no change" with route
tests on the cases version 4.5 listed: a one-off block of two hours, of three days and across
midnight; a mirror rule that no longer matches its leave; excluded dates on a one-off rule; and
"outside working hours" next to such a rule. Should a test show a difference, 1b states it and
updates `.ai/specs/2026-11-22-calendar-staff-availability.md`; otherwise that specification is not
touched. The route is a contract surface (API routes are stable under `BACKWARD_COMPATIBILITY.md`),
and its one consumer is the staff rows of the `customers` calendar.

Under option B no cross-check test is needed: `staff` and this module run the same expansion, and
each keeps the tests of its own layer — `staff` of the route, this module of the day-of-window
rule (section 8) on windows the function returns.

**Option A — the two coexist.** No source file of `staff` changes. After #13068 the two agree on
one-off rules, so the only cost of coexisting is two code paths that may drift apart again. The
review allows it "if both must coexist temporarily" and says where a parity test may not live:
"place the parity test in `packages/bookings` (or `planner`), **not** inside
`packages/core/src/modules/staff/lib/__tests__`". Both places have a cost the review does not
mention. A parity test has to call `buildStaffAvailabilityWindows`, so it has to import it. In
`packages/bookings` that is a compile-time import from `staff`, which the same review rules out
("zero compile-time imports from `staff`") and which this module's import-boundary test forbids
(section 6); the path also disappears the day `staff` leaves core. In `planner` it makes planner's
tests depend on `staff`, against the direction `staff/AGENTS.md` records — `staff` requires
planner, planner only soft-resolves one `staff` service. The module-coupling check would flag
neither, because it skips `__tests__`; the build after the extraction of `staff` would. The only
parity test that imports nothing from `staff` compares the function's output with windows written
down as literals, which pins this module's reading of `staff`, not `staff`.

So the plan is option B, in a pull request of its own after the planner one (P13 of section 21),
and section 21 carries one question to the maintainer about it. Since #13068, 1b changes no
behaviour, so answering "leave `staff` untouched" costs this module nothing.

#### Later phases, and where the function ships

From phase 2 the same loaded rules give a second answer: the **working windows** of the same
subjects in the same range, from their availability rules, through the availability function
planner already has, explicitly selecting its existing timezone-aware recurrence option for
declared-zone rules (section 18). One read of the rules, two pure functions over them. Phase 2's
own specification fixes the names.

The function reaches `main` in preparation pull request 1a before the bookings change; the move of
`staff` onto it is pull request 1b, after 1a (section 22; P13 of section 21); the review asked for that order ("Land small
`planner` prep PR first"). The module is not released ahead of it — the package ships from this
repository together with core.

Rejected paths, for the record: copying the rule expansion code to our side would mean one more
copy of the same logic that drifts apart. Reading custom fields of a rule would bring in the search
index, which catches up with a delay, so the loader reads base columns only. Our own unavailability
table would mean a doctor's leave entered in HR is invisible to the engine. (The label table of
section 21's second question is not one: it holds a label for a rule planner keeps, not a window.)

## 6. Where subjects come from

A subject rarely comes into being in the reservations module — the doctor is already in HR, the
excavator in the equipment registry. The module should see one list of things to reserve, no
matter where they come from.

### Own list of subjects

The module keeps its own list. A row holds only what is needed to reserve: where the subject
comes from, its identifier in that registry, a name to display, a category to group timeline
rows, and whether it is still in use. No contact data and no equipment details are here — the
truth stays with the provider. Every copied subject name is declared in this module's encryption
map, including resource names. A person's name is personal data even when its source
registry does not encrypt it; the source's storage policy is not an exemption for this new copy.
Provider reads and scoped booking reads use the platform's decrypting helpers (section 7.1).

Thanks to this, a reservation always points at one kind of row, and the engine, the timeline and
conflict detection do not branch on the subject type.

### Providers

A provider is a plugin that translates between the module and one registry. The module asks it
four questions in phase 1, and two more from phase 3 — which subjects belong to a role or a type
(section 17), and which role or type has a given name, for services defined in code (section 16):

- **create a new subject** — the plugin writes a record in its registry and returns the
  identifier,
- **what is its name and where is its card** — to show on the list and on the timeline,
- **when are these subjects unavailable in this date range** — one question about many subjects
  at once; the answer is flat windows for the conflict engine, each with the zone of its rule
  (section 5), or with no zone when the registry has none,
- **list what you have** — a paged list of records, from which an existing subject is picked.

The module ships two plugins in phase 1:

```
resources     equipment, rooms, vehicles      kind resource   new records through resources' create command
staff         people                          kind person     new records through staff's team-member command
```

The `staff` plugin gives leaves for free, because an approved leave request becomes unavailability
by itself.

**Crews come after the MVP.** A crew on a site is a team in `staff`, not a team member, so it would
need a plugin of its own. The owners took crews out of phase 1 and the MVP (P14 of section 21);
the prototype still draws them, because it shows all four phases. Nothing in phase 1 stands in the
way of adding them later: a crew plugin is one more registration through the public provider
contract below, with a kind of its own, and the engine, the timeline and the data model do not
branch on the kind (7.3). How a crew's unavailability would be read is the roadmap note of P12
(section 21).

A new record is created under the registry's own permission — `resources.manage_resources`,
`staff.manage_team` — checked before the provider's command runs, so the module never becomes a
side door into another registry. Undoing an add removes only our subject row; the registry's
record stays, because other modules may already use it.

A product can add its own plugin if it keeps subjects elsewhere. A new kind of subject needs no
change in the screens or in the engine.

**The built-in plugins have no private path.** `resources` and `staff` are
registered through the same public function and answer through the same public type,
`BookingsSubjectProvider`, as a plugin of another module — the card link included, which each
plugin builds itself (below). The engine, the routes and the screens reach a subject's registry
only through the provider registry; they do not know the two keys. A test registers a third,
foreign plugin and asserts that every screen and read treats it like the built-in ones
(section 13). The review of 17 December 2026 asked for this to be explicit.

**An organization can switch a provider off.** The settings hold a list of provider keys the
organization does not use (7.5). A provider that is switched off is not offered when a subject is
added, and its existing subjects behave as when its module is disabled (below). Under `reject` a
write that adds time for those subjects is then refused with 503 `unavailability_unknown`, because
their unavailability cannot be read (section 9, P17); the settings screen says so next to the
switch (section 25). Nothing else changes for other organizations, and no application
code is involved.

A plugin registers under a name — the same name that later sits in the "provider" column.
Registration goes through the plugin registry of the reservations module, and the reservations
module asks the registry for a plugin by name or for the list of all of them. This is the same
pattern Open Mercato uses to register shipping carriers and currency rate sources — not a key in
the dependency container, because one key there holds one implementation, and there are many
plugins. So the registry has **no DI key**. It is three functions and one type, named here so
that the name is part of what the maintainers accept, exported from
`@open-mercato/bookings/modules/bookings/lib/providers` — the same shape as the occupancy source
registry of section 20:

```ts
registerBookingsSubjectProvider(provider: BookingsSubjectProvider): void
getBookingsSubjectProvider(key: string): BookingsSubjectProvider | undefined
listBookingsSubjectProviders(): BookingsSubjectProvider[]
```

The two built-in plugins are registered by this module itself, from its own dependency
setup — the dependency points from `bookings` to `resources` and `staff`, never back, so those
modules stay unaware of reservations. A
third-party plugin is registered by the module that owns its registry. The name is short and
stable: `resources`, `staff`, and for foreign registries the identifier of their module. When a
plugin is missing because its module was disabled, the subjects of that provider stay visible,
but read-only.

### How the built-in plugins read their registries

Three of the four phase 1 questions are reads — the subject's name and card, the paged list behind
"add existing", and its unavailability, for which the plugin first reads the schedule assigned to
the subject. Both built-in plugins read the same way: through the platform's query engine, by
the entity's string id, with no import from the registry's module. The engine reads the entity's
own table, live, and joins the search index only for custom fields; the plugins ask for none — the
name, the schedule, the team and the resource type are base columns, so a change made a moment ago
is seen at once.

```
plugin        entity read                        columns
resources     'resources:resources_resource'     id, name, is_active, availability_rule_set_id, and
                                                 the resource type
staff         'staff:staff_team_member'          id, display_name, is_active, user_id, team_id,
                                                 availability_rule_set_id; role_ids from phase 3
```

- **`resources`** stays in core and is a declared requirement.
- **`staff`** is optional and on its way out of core. The version sent for review reached it only
  through a directory service that `staff` would register, `staffMemberDirectory`, extended with
  four list and lookup methods. The maintainer's review of 17 December 2026 rejected that
  (decision 5 of section 21): the directory specification
  (`.ai/specs/2026-07-15-staff-member-directory.md`) defines a narrow lookup from user ids to
  scheduling references and says of itself: "The service cannot enumerate all staff members
  and does not become a general directory API"; and the plugins are to "read
  `staff:staff_team_member` and `staff:staff_team` through `QueryEngine`, guarded by
  module-enabled checks and `staff.view` RBAC". So the `bookings` module adds nothing to `staff`, waits for
  nothing in #4350, and the `staff` plugin reads `staff:staff_team_member` as the table shows;
  `staff:staff_team`, which the review names too, is read by no plugin of phase 1, because crews
  are out of it (P14). This is the way the visit example on `main` already reads an optional `staff`
  (`apps/mercato/src/modules/example/lib/visitAvailability.ts`: the same entity id and columns
  of the same table, after a module check and a feature check).

Each read through the engine:

- carries `tenantId` and `organizationId`; soft-deleted rows are left out, which is the engine's
  default, and encrypted columns come back decrypted, which is its default too;
- **lists** filter the name with the engine's case-insensitive match, sort by name, and page at no
  more than 100 rows. `staff`'s own list routes search the same columns the same way, and the
  engine reroutes that match through search tokens when a tenant encrypts the column, so the
  plugin does not need to know whether it is;
- **lookups by id** deduplicate their input, read in chunks of at most 100 ids, and return
  inactive records too, because a subject's name must still resolve after its member is
  deactivated. An id that is missing, soft-deleted or in another organization is simply absent;

**The module check comes first.** Each `staff` read is preceded by `isModuleEnabled('staff')`
(`@open-mercato/shared/security/enabledModulesRegistry`), in the same file. That is not a
formality: asked for an entity of a module that is not enabled, the engine falls back to a table
name guessed from the id, and the table may still be in the database. It is also the guard the
module-coupling check asks for next to a reference to an optional module (section 5). When `staff`
is not enabled the plugin is not registered, and the rows of its subjects behave as "When
the provider's module is disabled" says below.

**Reading a registry needs that registry's permission.** Listing candidates for "add existing" and
looking a record up for a user show records of another module, so they require the registry's own
view feature — `resources.view`, `staff.view` — on top of `bookings.manage_bookings`; creating a
new record requires its create feature. The query engine does not apply another module's access
rules by itself, so the plugin checks the feature before it reads, through the platform's access
service (`rbacService.userHasAllFeatures`, which handles wildcards). A provider declares both
features when it registers, so a third-party provider cannot list its records to users its own
module would refuse. Three reads have no user to ask: the refresh of a copied name from the
registry's event, the scan, and the lookup of a subject's schedule inside a write. They run for
the module itself, scoped by tenant and organization, and return to a user nothing but what the
module already shows — the copied name and the dates of unavailability.

**The card link is built by the plugin, not by the registry.** A subject's card link is a backend
path of the registry's module — `/backend/staff/team-members/{id}` and the resource page of
`resources`. No service of `staff` returns it, so no backend route is
frozen inside a DI contract; the review asked for exactly that ("UI `href`s must still stay out of
DI DTOs and be built on the provider/UI side"). The path is a reference to another module in the
sense of the coupling check, so it sits behind the same module check.

Importing a foreign entity class would make a compile-time dependency across a module boundary,
and server-to-server HTTP is not a platform pattern. Writes to the registries go through the
command bus, which finds the handler by the command name, so no import of `resources` or `staff` is
needed on that side either.

**No import from `staff`, checked by a test.** The plugins name entities, columns, features,
commands and paths of `staff` as strings and declare the shape of the rows they read as their own
local types. The module adds an import-boundary test that fails on any import from the `staff`
module — the same kind of test it keeps for the timeline library and the date adapter — so the
build does not break the day `staff` leaves core for `@open-mercato/staff`.

**What this depends on in `staff`, said plainly.** The plugins depend on two table names and on
the columns listed above. `BACKWARD_COMPATIBILITY.md` protects them as database schema, which is
additive-only: "MUST NOT rename existing tables or columns". It has no line that freezes entity
ids as such; the id follows from the entity's class name, so a renamed class would change it
without touching the table. And `staff/AGENTS.md` calls its entity classes "module-internal" and
lists its public surfaces without these reads. The review's decision takes precedence over that guide for
this module; section 25 keeps the risk, and the import-boundary test together with the provider
tests of section 13 is what notices a break.

**Names stay fresh through the registry's events.** The name on our row is a copy (7.3). Each
built-in plugin subscribes to the update events of its registry's records — the CRUD events of
resources and team members — and refreshes the copy of every subject that points at the
record. When the registry's module is disabled, the last known name stays.

The `resources` and `staff` plugins answer the unavailability question the same way: they take the
schedule of each subject from their registry, load planner's rules for the subjects and their
schedules, and call planner's expansion function (section 5). The question is part of the contract
so that a foreign registry can answer differently — for example from its own calendar.

### How it looks in the interface

There is one list of subjects — excavators, doctors and rooms side by side, with a column that
says what each one is.

When adding, there is one choice of kind: a person or a thing. A person goes to the HR registry as
a team member, a thing to the resources registry. Crews, which the prototype draws as a third kind,
come after the MVP (above).
The form asks only what reservations need — the name, the category and the zone. Everything else
about a doctor or an excavator is described in its own registry, which the subject's card links
to; the module does not copy those forms.

The choice is made once and saved in the row. Later nobody guesses anything.

The second path is adding something that already exists. A company that kept equipment and
people before enabling reservations picks them from the provider's list and fills no form — only
our row is created. This is a normal case, not an exception. The list shows records not yet on our
list, with a search box, paged; records the registry marks inactive are shown as such and can still
be attached.

**A subject is never removed, only taken out of use.** Its history stays. A subject not in use takes
no new reservations: any later write that lists it is refused with 400 `subject_inactive`. Taking it
out of use is allowed while it still has open reservations; their bars stay, and the dispatcher
moves them to another subject. A subject is removed only by undoing its own addition. Re-adding a
removed one restores its old row, sets it back in use and takes its name fresh from the registry.

### Writes to foreign registries

The module creates a record in the provider's registry when that is the only place where the
thing should exist. Without this it would not be self-sufficient: adding a doctor would need a
trip to another module.

What it never does: it never copies its own truth into foreign tables. Reservations, occupancy and
conflicts live only in the module. Writing in two places without a shared transaction risks a
reservation that exists while the other module does not see it.

Adding a subject is two writes in two modules, and there is no shared transaction over them. The
order is fixed: first the record in the provider's registry, then our row. If the second step
fails, a record stays in the registry with no entry on our side. We do not hide this: the user
sees an error that carries the identifier of the record already created, and the record can be
attached by the second path — "add existing". Sending the
form again would create a second record at the provider, so after such an error the screen does
not repeat the write; it offers to attach the record that was already created. The pair
"provider + identifier" is unique among our rows, so one provider record cannot be attached
twice.

Creating a record in a foreign registry is subject to that module's permissions, not ours. Who
can add a subject depends on the permissions to the registry of people or resources.

### When the provider's module is disabled

The same holds when the organization has switched the provider off in its settings (7.5).

The subject row stays, and the reservation history does not break. The subject stops being
available for new reservations, and its name comes from the last remembered state. Its
unavailability is unknown from that moment — there is no plugin to ask — so the timeline marks
the row as "unavailability unknown" instead of showing it as free, and the scan skips conflicts
with unavailability for that subject. Under `reject` a write that adds time for it is refused with
503 `unavailability_unknown`; under `advisory` it passes with a conflict marked `unknown`
(section 9).

## 7. Data model

All tables of the module look alike. The primary key is a UUID. Every row belongs to an
organization and a tenant, and every query filters by both. There is also a creation date, a last
change date and a deletion field — we do not delete rows from the database, we mark them as
deleted. The last change date has one more role: the system uses it to detect that two people
edited the same record at the same time.

Some tables are exceptions, each for its own reason. `bookings_settings` has no deletion field
(7.5). `bookings_idempotency_keys`, `bookings_reported_conflicts` and `bookings_scan_state` are the
module's bookkeeping, not records anyone edits: their rows are removed for real when what they
record is gone or has expired (sections 4, 9), and they have no last change date used for locking.
`bookings_holidays`, `bookings_conflict_policy_exceptions`, `bookings_source_severities` and
`bookings_provider_settings` are removed for real as well: the settings screen sends each list whole and the save replaces the stored rows, so a holiday removed
and added again for the same date never meets a soft-deleted twin under its unique index.
`bookings_pool_cursors` (phase 3) is bookkeeping of the same kind. `bookings_booking_services`
(phase 3) is removed for real too: a reservation's lines are saved whole and replaced on each save
(section 16).

Three snapshots — the confirmed warnings on a reservation (phase 2), the requirement copy on a
service line (phase 3) and the consent proof of a page request (phase 4) — are the only `jsonb` in
the module: each is written once, read whole and never queried by its parts, the shape `checkout`
keeps for its consent proof.

Table names start with the module name and are plural, as everywhere in Open Mercato:
`bookings_bookings`, `bookings_participants`, `bookings_targets`, `bookings_settings`,
`bookings_subjects`, `bookings_subject_categories`, `bookings_holidays`,
`bookings_conflict_policy_exceptions`, `bookings_source_severities`, `bookings_provider_settings` in phase 1; `bookings_services`, `bookings_service_requirements`,
`bookings_booking_services` and `bookings_pool_cursors` in phase 3 (sections 16, 17); `bookings_pages` and
`bookings_page_requests` in phase 4 (section 19); `bookings_idempotency_keys`,
`bookings_reported_conflicts` and `bookings_scan_state` in phase 1 (sections 4, 9, 7.5).

Columns that a later phase brings are marked with that phase below. Each one is nullable or has a
default, so its migration adds and never rewrites.

Every list in the module is a table or a set of typed columns, and `jsonb` is used only for the three
write-once proof snapshots named below: nothing else has a variable shape, and `jsonb` would only
cost the types and the constraints. So the later-phase lists are tables too: the allowed subjects of
a service requirement (phase 3) and the services of a booking page (phase 4) are join tables,
`bookings_service_requirement_subjects` and `bookings_page_services`. A list of variable
length that one row points at — holidays, policy exceptions, categories — is a table, because the
database schema only grows: splitting a column into a table after the first release is a
migration of meaning, adding a table is not.

### 7.1 Reservation

| Column | What it holds |
|---|---|
| target | pointer to a target row; required |
| from / to | time window as instants; for working days the start of the first day and the start of the day after the last one, in the target's time zone; both empty means the reservation waits to be placed |
| status | planned, active, completed, cancelled, no_show |
| duration | a value and a unit: working days in steps of half a day, or minutes; days with their own hours from phase 3 (section 18) |
| expected start | the date by which the reservation must be on the timeline; always required |
| last reported warning | the state at the last signal: the number of working days left, 0 on the expected start day itself, or "overdue"; empty when nothing was reported |
| note | encrypted free text; a preferred date range, when there is one, is written here — a field of its own may come later |
| override reason | phase 2: encrypted reason why a user wrote despite warnings; confirmed warnings store only identifiers and comparison fields, never names or free-text reasons |
| services | phase 3: zero or more lines in `bookings_booking_services`, each with its service, a copy of its name, its duration and its price (section 16) |
| price | phase 3: the total of its lines, net and gross, their currency, and whether a line had no price; empty with no line (section 16) |
| duration adjustment | phase 3: the manual change of the duration over the sum of its lines; zero by default (section 16) |
| page, confirmation | phase 4: the public page it came from, and awaiting, confirmed, declined or expired; empty for reservations made by staff (section 19) |
| payment link | phase 4: the id of its current `checkout` payment link; cleared by a change after confirmation, so a transaction on an older link does not mark it paid (section 19) |
| paid | phase 4: when the payment link was paid (section 19) |

**Sensitive-field inventory.** The module's `encryption.ts` exports
`defaultEncryptionMaps: ModuleEncryptionMap[]` using the type from
`@open-mercato/shared/modules/encryption`. It covers the target name, every subject's copied name,
the booking note, the override reason from phase 2, and the request contact fields from phase 4.
Names and free text can identify patients, guests or staff; there is no provider-dependent opt-out.
Reads use `findWithDecryption` / `findOneWithDecryption` from
`@open-mercato/shared/lib/encryption/find` with explicit tenant and organization filters and scope.
The confirmed-warning snapshot stores kind, source, subject/other record identifiers and the
window/comparison fields required by section 9, without display names, labels or personal reasons;
the UI resolves display text through authorized reads. New fields that can hold personal data
must extend this inventory before their phase ships. Encryption uses the platform mechanism and
its configured mode, without custom cryptography.

**A reservation without dates is a normal state.** A commitment that has no window yet — in the
interface "unplaced". It is not broken and not wrong.

**Status is not the same as placement.** A reservation can be active and still unplaced, or only
planned but already on the timeline.

Statuses split into open (planned, active) and closed (completed, cancelled, no_show). No-show
is the third way to close: the target did not turn up. The slot is freed, but the work was
neither done nor called off, so reports count it apart from cancellations. Allowed transitions:

```
planned    → active                     someone confirms the work has started
open       → completed | cancelled | no_show
                                        closing is allowed from any open state
completed  → planned | active           undoing a mistake
no_show    → planned | active           undoing a mistake
cancelled  → nothing                    terminal state; a restart is a new reservation
```

Every other transition is rejected. Occupancy and conflicts count only open reservations.
Bringing a completed or no-show reservation back to open restores occupancy and follows the
same rules as placing (section 9).

The matrix is about status changes a user asks for. Undo is not a status change: undoing a cancel
restores the reservation as it was, under the same checks as any write (section 12). The user who
cancelled can undo it, from the message that confirms it or from the audit log, and so can a user
allowed to undo others' actions (section 12, Undo); since a cancelled reservation takes no other
write, the cancel stays its author's latest entry on it and stays undoable. No status change
reopens a cancelled reservation. On a closed reservation, undo of any entry other than the closing
status change — a create, a move, an edit, by anyone — is refused with 422 `booking_closed`.

**Unplacing.** A placed, open reservation can be taken off the timeline: its dates are cleared, its
duration and expected start stay, and it waits in the unplaced list again. The slot is freed, and
the coverage warning counts from the expected start as for any unplaced reservation. A date that
falls through is common in dispatch, and keeping a wrong bar until a new date is known would hold
a slot that is not needed.

**Changing the target of a placed reservation** keeps its start as a local date and recomputes its
window in the new target's zone (section 8), then checks conflicts again, like a move.

**A reservation is never deleted by a user.** Cancelling is the way out, because a cancelled
reservation keeps its history and counts in reports. The only path that removes one is undoing its
creation. Placing an already placed reservation is refused with 422 `booking_placed`, and moving an
unplaced one with 422 `booking_not_placed`; resizing an unplaced one is allowed and changes only its
duration.

**Limits.** A duration in working days is at most 365; a note at most 2000 characters; every name
at most 200. The reservation form proposes today as the start and as the expected start, and one
working day; the expected start is its own field and is not copied from the start afterwards.
Busy subjects are marked in the subject picker but can still be picked — under `advisory` that is
a decision, not a mistake.

**A closed reservation is read-only.** On a completed, no-show or cancelled reservation every
write except a status change is refused with 422 `booking_closed`: the dates, the length, the
target, the participants and the note of a finished reservation do not change. To correct one, it
is reopened first, and reopening runs the conflict check like a placement.

A person or the product changes the status, never the passing of time. The module does not flip a
reservation to "active" at midnight on the start day — it could not do that for a reservation
without dates.

**Interval bounds.** An interval is closed on the left and open on the right: "to" is the start of
the day after the last working day. Two intervals conflict when one starts before the other ends
and ends after the other starts — touching intervals do not conflict. The same rule works for
reservations and for unavailability windows.

**Duration is the input, the end is computed.** When placing, the user gives the start day, and
the server computes the end from the duration and the working calendar. "Resizing" a bar changes
the duration, and the end is computed again. The end is never given directly, so the three fields
cannot drift apart.

**Half a day on a day scale.** A half extends the end by a full day: 2.5 days take three working
days on the timeline, and the last one is a half day. Conflicts count whole days — two half-day
reservations on the same day are a conflict, because on a day scale we cannot tell morning and
afternoon from morning and morning. So the half is information for planning and totals; it does
not decide occupancy. Half days exist only in the unit "working days"; a reservation in minutes
has its real hours (section 18).

Four things are guarded by the database itself: the from/to pair is set fully or not at all, "to"
is after "from", the duration is positive and, in working days, goes in steps of half a day — the
numeric type alone would let one third through — and one subject appears at most once in one reservation, by
a unique index on reservation and subject (7.2). We declare these constraints on the entity, not
by hand in the migration. A constraint added by hand does not reach the saved schema snapshot and leaves a drift
that nothing fixes later.

The expected start is not part of these constraints, because it is always required. The coverage
warning is counted from it, so a reservation without it would be invisible to alerts. The form
proposes one (see Limits above), and the user can always change it.

### 7.2 Reservation participants

| Column | What it holds |
|---|---|
| reservation | which one it belongs to |
| subject | pointer to a row in the subjects list (section 6) |
| role | performer, place, supporting equipment |
| requirement | phase 3: the merge key of the requirement it fills — participant role, source, reference — when the reservation books services (section 16) |
| picked automatically | phase 3: whether the module picked it from a pool (section 17) |

The role comes from a closed list. The phase 1 screen always writes "performer". The
same subject cannot appear twice in one reservation — it would conflict with itself.

The reason: one reservation can take several things at once. A visit takes a doctor and a room, a
service job takes a bay and a technician. If the subject sat in a column of the reservation, the
only way out would be two separate reservations. Then cancelling one leaves the other busy,
because nothing ties them together.

**The model, the engine and the API take a list of participants from phase 1.** The
write commands accept one or more participants, each with a role; at least one is required.
The occupancy service, the timeline read and the conflict read answer per participant. Only the
phase 1 screen writes exactly one participant, with no field for a second one. Adding
that field in phase 2 is a screen change: the routes, the events and the tables do not move, so no
consumer built on them has to follow.

The engine counts occupancy separately for each participant. A reservation is in conflict if at
least one of its participants is. Cancelling the reservation frees all of them at once; removing
one participant leaves the others in place.

### 7.3 Subjects

| Column | What it holds |
|---|---|
| provider | which registry the subject comes from |
| provider id | its key in that registry |
| name | a copy of the name, to show on the list and the timeline |
| category | optional pointer to a row of `bookings_subject_categories` (below) |
| kind | what the provider registers (section 6): `person` or `resource` in phase 1; stored as text, not as a database enumeration, so a later provider — one for crews — adds its kind without a migration |
| time zone | the zone the subject's unavailability is read in; written from the organization's zone when the row is created (section 8). It can be edited at any time — no stored instant of ours depends on it — and the form warns that the days its existing unavailability lands on may shift |
| in use | whether it can still be reserved |

`bookings_subject_categories` — the module's own dictionary of categories, to group timeline rows
and to carry the conflict policy exceptions (section 9) and, from phase 2, the buffer (section 18):

| Column | What it holds |
|---|---|
| name | unique per organization, case-insensitive, among non-deleted rows |
| icon, colour | how its rows look on the timeline |
| buffer | phase 2: minutes after each reservation of its subjects (section 18) |
| day | phase 3: optional definition of a day for the unit `days` — a start and an end time (section 18) |

A category is the module's own entity, so the pointer from a subject is an ordinary relation inside
the module, not across a boundary. A category used by any subject cannot be deleted; the refusal
gives the count of subjects. A category named by a policy exception (7.5) cannot be deleted either,
until the exception is removed; the refusal says so.

The name is a copy, not the source. It refreshes when the provider reports a change; when the
provider's module is disabled, the last known one stays. No other data about the subject lives
here.

The pair "provider + identifier" is unique among non-deleted rows. When an added subject is removed
by undo and added again, the write code finds the deleted row and restores it instead of creating a
second one — the reservation history stays with the same row. The index alone does not force
this; it only does not block adding the same doctor again forever.

### 7.4 Target

| Column | What it holds |
|---|---|
| name | name of the target; for a person, taken from their record in `customers` |
| kind | `person` or `other`, chosen when the target is created and not changed afterwards (P16); how phase 4's provisional target fits it is decided with phase 4 (section 19) |
| customer | for a person, the required link to a person in `customers`; for another target, an optional link to a company: its kind and identifier |
| colour | optional, the colour of its bars on the timeline; a new target without one takes the least-used colour of a fixed palette that holds no red, orange or amber, because those mean conflicts and warnings |
| time zone | the zone of the place where the work happens; decides the days of its reservations (section 8); written from the organization's zone when the row is created |
| provisional | phase 4: the target was created for a public request and is hidden from lists, picker and search until staff confirm it (section 19) |

A target is someone or something that comes back. "Peter" stays in the database for good, and the
next reservations simply attach to him. A target has no dates — the reservation has dates.

If a target meant a single rental, a customer coming for the twentieth time would have twenty
entries. Nothing would tie them together, and a fix in the customer's data would mean twenty
fixes.

Names need not be unique: two sites called "Warehouse" can both be real. When a new target gets a
name an existing one already has, the form warns and shows the existing one, so a duplicate is a
decision, not an accident.

The core does not know what a target is. It holds only the name and, when there is one, the link
to a customer; phone, e-mail, address and everything else is added by the product — as custom
fields or as a link to its own entity: a site, a patient. Changing them lives there too. None of
these fields is in the core.

The link to `customers` is the one link the module knows, because a booking for a customer is the
common case and because public pages need it (section 19). It is an identifier, not a relation
(section 15). From a linked target the module shows the customer's name and a link to their card,
and the customer's card shows their reservations through an injected tab. **A person is always a customer.** A target of kind `person` is linked to a person in
`customers` — picked there or created there, through the normal `customers` commands and their
permissions — and a reservation for a person who is not in `customers` cannot be made (product
decision of 18 December 2026, P10 of section 21). Its name is taken from that record and follows a
rename through `customers.person.updated`, the way a subject's name follows its registry
(section 6); it is never typed in. So every person this module books is reachable by a privacy
request for that person (section 14). A target of kind `other` — a construction site, a herd — may
stay unlinked or be linked to a company. When `customers` is disabled, no person target can be
created; existing ones stay bookable, their link stored and not shown. A person target whose link
an erasure cleared (section 14) cannot be booked again. When the linked person is deleted in
`customers` without an erasure (`customers.person.deleted`), the target keeps its link and its last
name, shows the person as deleted, and takes no new reservation; its reservations stay as they are.
Only an erasure removes the name (section 14). The link stores the id of the customer entity, not
of the person's profile. The events of `customers.person.*` carry both: `id`, which on a delete is
the profile's id, and `entityId`, the customer entity's (`customers/commands/people.ts:276-278`,
`:1771`); the subscriber matches targets on `entityId` only. Undoing the delete restores the person
and emits `customers.person.created` (`people.ts:1211`); on it a target linked to that `entityId`
drops the deleted mark and is bookable again, its name refreshed from the record.

The tab goes into the spot `detail:customers.person:tabs`. `customers` declares that spot in its
`extension-points.ts` (`detail.personTabs`) and the person page renders it, so the tab is a widget
injected from this module and no file of `customers` changes (section 23).

**The target name is personal data** when the target is a person — a patient, a guest. `customers`
encrypts the display name of its people, so the module declares the target name in its encryption
map too, and reads targets through the platform's decrypting queries. The search box over targets
then works the way search over encrypted customer names works today.

When creating a reservation, the target is picked only from a list, with a search box. A new
target cannot be typed in — otherwise the same person would enter the database in several
spellings, and the history would fall apart.

### 7.5 Module settings

One row per organization. It appears on the first save of the settings screen. Until a row
exists, reads return the built-in defaults from memory and write nothing — a read never turns
into a write.

One setting has no default: the time zone. Guessing it — from the server, from the first user's
browser — would freeze a possibly wrong zone into every target and subject created in the
meantime, because they copy it (section 8). So the row is not seeded at tenant creation: an
installation chooses its zone once, before anything is booked. Until then every write of the
module that needs the settings — creating a target, creating or adding a subject, and every write
of a reservation, placed or not — answers 409 `settings_required`, and the screen sends the
administrator to the settings first. So does the timeline read, which cannot draw a day without a
zone. Lists are unaffected: empty lists need no zone. Subject categories and the settings save
itself need no zone either — the save is how the zone arrives. The scan skips an organization with no
settings row instead of creating one.

The settings screen saves section by section — calendar, threshold, conflict policy, zone — and the
other sections stay locked until the zone is saved; a first save without a zone is refused with 400
`time_zone_required`. At least one weekday must stay a working day.

| Column | What it holds |
|---|---|
| free weekdays | seven boolean columns, one per weekday — a closed set that never grows, typed day by day |
| warning threshold | how many working days before the expected start to warn; a whole number from 0 to 250, default 5; 0 warns only on the expected start day itself |
| time zone | the organization's zone, as a name from the standard list; required, no default |
| default conflict mode | `advisory`, `confirm` (phase 2) or `reject`; `advisory` by default (section 9) |

`bookings_holidays` — one row per holiday: a real `date` column the database validates, a label,
unique per organization and date, so the same day cannot be entered twice. Holidays are added and
removed one at a time and imported a year at a time, so they are rows, not a list in the settings.
The screen saves the calendar section as a whole: the list sent replaces the stored one, at most
1000 holidays, each label at most 120 characters, a duplicate date refused.

`bookings_conflict_policy_exceptions` — one row per category that departs from the default: the
category and its mode, unique per organization and category. A missing row means the default. At
most 200; an exception for a category that does not exist is refused with 400 `unknown_category`.
A column holding "the other categories" could not have grown a third mode; the table can.

`bookings_source_severities` — one row per occupancy source the organization configures
(section 20): the source id, whether the source is in use, and for a product source `warning` or
`blocking`; unique per organization and source. A missing row means the source is in use with its
default severity. A source that is not in use is not asked for this organization anywhere — not on
the timeline, in a write, in the scan or on a public page — exactly as if the application had left
it out of the set. A built-in source can be switched off the same way, but its severity is not a
setting: its kind keeps the rules of section 9, and a severity sent for a built-in source is
refused. The settings screen shows one line per source of the availability service — the service
the application runs, not every registered one — in the conflict policy section, and saves the
list whole: the save replaces the stored rows, so a row of a source that left the set stays and
does nothing until the next save drops it. An unknown source id, or a severity for a built-in
source, is refused with 400 `unknown_source`; at most 100 rows. The rows have no last change date
of their own: like the policy exceptions, they are saved with the conflict policy section, which
the settings row's last change date guards against a concurrent edit.

`bookings_provider_settings` — one row per subject provider the organization has configured
(section 6): the provider key and whether it is in use, unique per organization and provider. A
missing row means the provider is in use. Saved whole with the same section, under the same rule:
an unknown provider key is refused with 400 `unknown_provider`; at most 100 rows.

`bookings_scan_state` — the scan's own bookkeeping, one row per organization and per time zone in
use there (section 9): the last local date processed in that zone.
Nobody edits it, so it has no last change date used for locking. It is kept off the settings row on
purpose: the scan writes its watermark once per zone per local day, at any hour, and a settings row
bumped at a random hour would make an administrator's save fail with a stale-version conflict for
nothing.

The working calendar is state here. The free-day windows that follow from it are not stored
anywhere, because they can be computed from these settings.

**Changing settings does not recompute stored reservations.** The end of a reservation is computed
when it is placed or resized, and it stays; a new holiday does not move bars already on the
timeline — the dispatcher sees a bar on a free day and decides whether to move it.

Zones work the same way. Changing the organization's zone changes only the default for rows
created afterwards; existing targets and subjects keep their own zones (section 8). A target's
zone is different, because it decides what its stored instants mean: a reservation in working days
is stored from one local midnight to another, and after a zone change those instants no longer
fall on midnights — the day scale would read them as touching an extra day. So a target's zone can
be changed only while it has no open, placed reservation in working days; the refusal (409
`target_zone_locked`) says how many stand in the way. The change takes the target's lock before
it counts (section 9). Reservations in minutes keep their instants under any zone and do not
block it.

Changing the warning threshold takes effect from the next scan, and the counter on the reservation
serves only to filter out repeats — after a threshold change the scan may emit one extra signal,
and that is fine.

The settings table has no deletion field because nothing ever deletes a settings row — there is no
action for it. The platform's usual answer to a unique key over soft-deleted rows, a unique index
over the rows that are not deleted, would work here too; it is simply not needed.

**Why a table and not the platform's module configuration.** First, the platform's module
configuration service is keyed by module, name and tenant: it stores an organization but never
looks a value up by it, so it cannot hold one working calendar per organization. Second, the
settings here are not simple values: the policy exceptions and holidays are rows that point at
other rows, and the day boundary of every write reads them inside the write's transaction. That is
the shape of a module's own table. `sales` keeps its document-number settings in one, seeded when
a tenant is created and created on first save for organizations that were not seeded; this module
seeds nothing, because the zone has no default, and creates the row on the first save.

### 7.6 Indexes

Every read named in section 12 and every scan step has its index:

| Table | Index | For |
|---|---|---|
| `bookings_bookings` | (tenant, organization, start, end) over open, non-deleted rows | the timeline, the conflict read and the occupancy service by window |
| `bookings_bookings` | (tenant, organization, expected start) over open, unplaced, non-deleted rows | the unplaced list and the coverage scan |
| `bookings_bookings` | (target) over non-deleted rows | target delete and zone change counts |
| `bookings_participants` | (subject, reservation) unique over non-deleted rows | conflicts per subject; one subject once per reservation |
| `bookings_participants` | (reservation) | loading a reservation's participants |
| `bookings_subjects` | (provider, provider id) unique over non-deleted rows | add and re-add |
| `bookings_subjects` | (tenant, organization, category, id) over non-deleted rows | scoped timeline candidates; encrypted names are ordered after decryption, not by this index |
| `bookings_targets` | (tenant, organization) over non-deleted rows; from phase 4 also non-provisional | the target list and picker |
| `bookings_targets` | (tenant, organization, customer kind, customer id) over non-deleted rows | the reservations tab on a customer's card |
| `bookings_reported_conflicts` | (participant, other side) unique | the novelty check of writes and the scan |
| `bookings_scan_state` | (tenant, organization, zone) unique | the scan's watermark |
| `bookings_subject_categories` | (tenant, organization, lower(name)) unique over non-deleted rows | one spelling per category |
| `bookings_holidays` | (tenant, organization, date) unique | the working calendar |
| `bookings_conflict_policy_exceptions` | (tenant, organization, category) unique | the policy of a write |
| `bookings_source_severities` | (tenant, organization, source id) unique | whether a source is in use, and the severity of a product source in a write |
| `bookings_provider_settings` | (tenant, organization, provider key) unique | whether a provider is in use |
| `bookings_settings` | (tenant, organization) unique | one row per organization |
| `bookings_booking_services` | (reservation, position) unique | phase 3: a reservation's lines in order |
| `bookings_services` | (tenant, organization, product) unique over non-deleted rows; (tenant, organization, definition key) unique where the key is set, deleted rows included | phase 3: one definition per product; the seed's lookup by key (section 16) |
| `bookings_idempotency_keys` | (scope, key) unique; (tenant, organization, created at) | the duplicate check; the clean-up on insert and by the retention schedule (section 14) |

Alphabetical row order uses the platform's existing encrypted-field sort path in
`packages/shared/src/lib/query/engine.ts` and `encrypted-sort.ts`: project scoped candidate ids and
sort fields, decrypt with bounded concurrency, sort before slicing the page's ids, then fetch full
rows for those ids. Category name and subject name form the order, with id as the stable tie-break;
SQL ordering of ciphertext and plaintext shadow sort columns are not acceptable substitutes.
Forward `meta.encryptedSortRowCapWarning` and surface it on the timeline when the operator's
`OM_ENCRYPTED_SORT_MAX_ROWS` cap limits the candidate set; do not claim complete alphabetical
paging in that case. The expected scale remains hundreds of subjects per organization; measure
the existing decrypt/sort path against the timeline budget rather than inventing a new sort engine.

The timeline read costs a fixed number of bulk queries per view: the slim sort-candidate projection
and full page fetch described above, one query for their
bars by window over the first index, one bulk question per provider for unavailability, one read of
the settings and holidays. "Hide unavailable" filters the page after the providers answer, so a page
can hold fewer rows than asked; the answer says so and the screen fetches the next page.

### 7.7 Search

Targets and subjects are searched by name in pickers and lists. Both names are encrypted, so a
plain `LIKE` cannot find them. The module declares `search.ts` configurations using the platform's
hashed search tokens for both, the way `customers` does for its people. These match from the start
of a word, three characters and up, not inside a word; that is the picker's stated behaviour.
Authorized result formatting decrypts the name and adds its kind and category. Encrypted names,
notes and override reasons must not enter plaintext fulltext fields or embedding input through
generic fields, explicit `buildSource` text, presenters or links. Provisional targets (section 19)
are not indexed until they become normal targets.

## 8. Working calendar and time zones

### We keep the working calendar on our side

Free weekdays, holidays and the organization's time zone are module settings (7.5). They answer
one question: what does "a day" mean in this company.

They are not rules in `planner` and not an entry in the platform configuration. The reason:
`planner` holds rules pinned to a specific subject, and the working calendar is not about any
subject — it is about the whole company. The platform has no holiday table anywhere else; `staff`
holds no calendar data. This working calendar is the first one on the platform.

We do not store free days anywhere separately. They can always be computed from these settings.

### Three zones, each owned by someone

One zone per company is enough for a clinic whose patients come to one building. It breaks for the
case the module is meant to serve: sending people and equipment to places that are somewhere else.
A technician sent across a border is due at 13:00 local time at the place of work; the dispatcher
sits in another zone. Read in the dispatcher's zone, the visit lands two hours off, on the wrong
side of a working day, and the coverage warning counts to the wrong date.

So each side of a reservation is read in its own zone:

| Zone | Stored on | What it decides |
|---|---|---|
| the organization's | settings (7.5) | the default for the two below; everything that has no target — the timeline axis, the "now" line; the scan's tick is hourly and its days are per target zone (section 9) |
| the target's | each target (7.4) | the days and the wall time of the target's reservations; "today" for their coverage warning |
| the subject's | each subject (7.3) | the days of the subject's unavailability — a leave belongs to the person, not to the trip |

A technician's leave is entered by HR in their own calendar; it does not move because a booking
sends them abroad. The visit does. A reservation has exactly one target, so its zone is never
ambiguous, even when participants come from different places.

The target's and the subject's zones are written from the organization's zone when the row is
created and can be edited later. A read never falls back from one to another — each row states its
answer. Changing the organization's zone therefore leaves existing targets and subjects as they
are; a site abroad does not move because the head office did.

Not the zone of the person who looks, and not UTC. If the viewer's zone decided, the same
reservation would fall on different days for different people. UTC fails the same way: "from 3 to
5 August, from local midnight" read in UTC gives 2–4 August. We show the viewer's zone when it
differs, but it never moves a reservation.

### What sits in the database

We store exact instants, saved in UTC. The start and end of a reservation's days are computed in
its target's zone, not at UTC midnight — in a real zone the day does not always start at the same
hour.

Duration is counted by calendar dates, not by adding twenty-four hours. A working day is a
calendar day, so a day of 23 or 25 hours breaks nothing.

A start on a free day is allowed and counts as the first working day — the dispatcher put it there
on purpose — and the free days after it are skipped: three working days from a Saturday cover
Saturday, Monday and Tuesday. The write goes through, and the response flags the free start. A job
that really covers a whole weekend is expressed in the unit `days` of phase 3 (section 18), which
counts calendar days; until then it is two reservations.

### Entering and showing

In timeline operations the user gives a date, and the server computes the instant in the target's
zone. The browser decides nothing. Next to every shown date you can see which zone it is in — the
same zone is one hour off UTC at one time of year and two hours at another.

The timeline axis gets its days already resolved on the server, in the organization's zone, and
draws them on a UTC grid, so the browser's zone never moves a column. A bar stands on its target's
dates; the "now" line stands on the organization's wall clock at the time of the read.

Clock changes are settled in code. In spring 02:30 does not exist, so such an entry is moved
forward. In autumn 02:30 happens twice, so we take the first one. The machine that happens to do
the computing must not decide this, because the server and the browser would store two different
instants for the same entry.

We accept only zone names from the standard list and check them on write. A bare offset like
"GMT+3" is rejected — it says nothing about when the clock changes.

Zone conversions go through `date-fns`, at the version core already pins, and `@date-fns/tz`, the
zone package of the same authors. Both are already production dependencies of `packages/core` and
`packages/ui`, so the module adds no library to the repository — only the two entries in its own
`package.json`, at the versions those packages pin. Core also still carries the older third-party
`date-fns-tz`; the module does not use it. Every import of either library lives in one adapter file
that exposes the module's own vocabulary — a bare date, an instant, a wall time — and never lets a
library type out; a guard test fails an import anywhere else. Clock changes are
resolved by hand in that adapter, not by the library's constructor, because the constructor
settles a repeated or skipped wall time through the host's zone — exactly what the rule above
forbids.

### Zones do not reach the engine

The conflict engine gets ranges and nothing more. A reservation and an unavailability window look
the same to it. Working-day arithmetic also works on dates alone. The zone matters only at the
edge, where a stored instant turns into a range of dates: a reservation's in its target's zone, a
window's in its subject's.

**On the day scale the two are compared as dates, not as instants.** A leave on Monday in Lisbon
and a visit on Tuesday in Warsaw share an hour of wall clock; an instant comparison would call that
a conflict — the very case the per-target zone exists for. So the reservation's dates and the
window's dates are intersected. Instants decide only for reservations in minutes (section 18).

One consequence for reads. Dates are compared in each owner's zone, while the database holds
instants: two visits on 2 June, one on Kiritimati (UTC+14) and one in Honolulu (UTC−10), share the
date and not a single instant. Every query that loads candidate reservations by instants widens its
range by twenty-six hours on each side — the distance between the earliest and the latest zone on
Earth, UTC+14 and UTC−12 — and lets the engine decide.

### We read unavailability windows the same way planner does

An unavailability rule has a time zone field in the database.
`plannerAvailabilityService.getMergedAvailabilityWindows` and `lib/availabilityMerge.ts` already
expose `respectTimezone` and `weeklyScheduleTemplate`. With `respectTimezone: true`, recurrence
expansion uses the rule's declared zone and calendar-day arithmetic across DST; omission preserves
the existing UTC behavior. The new expansion function must deliberately reuse that zone-aware recurrence
path for declared-zone rules, including the weekly-template option where applicable, without
changing defaults for existing callers. One-off rules take the function's own path (section 5):
since #13068 planner's branch for one-off rules keeps the stored start and duration, but the
availability function diverts one-off unavailability into override days and gives no window for
it (`availabilityMerge.ts:224-236`), so the function expands one-off rules itself, with planner's
own parser.

The write-side anchor of a rule's start is settled for new rows. PR #5868 was closed without
merging; its successor #8110 is merged (`5cfb245d54`, 30 October 2026). Since then planner's weekly
and date-specific editors anchor each wall-clock time in the rule's declared zone, and a full-day
block runs from local midnight to the next local midnight. The upgrade note of that change says
what it leaves behind: "Rows written before the upgrade are not re-anchored; they stay offset from
newly written rows until they are replaced", and a zone the runtime cannot resolve is anchored to
UTC (`upgrade-notes/versions/0.8.0-to-0.9.0.md`). Issue #5862 is still open. So the module handles
both current and older rows:

- the day-of-window rule below takes the rule's declared zone as its **first** anchor whenever that
  zone resolves, so it is right for every rule written since #8110 without guessing;
- the expansion function this specification adds to planner (section 5) reuses planner's existing zoned
  recurrence machinery rather than creating another timezone engine, and it re-anchors nothing: a
  rule written before #8110 is expanded as it is stored, and the fallbacks of the day-of-window
  rule place it. Its unavailability projection and one-off window contract are specified in
  section 5 and were settled by the review of 17 December 2026 (section 21).
  Tests cover declared-zone recurrences across both DST transitions, weekly templates, one-off
  stored hours, a row anchored the pre-#8110 way and the unchanged behavior of callers that omit
  `respectTimezone`.

There is one side effect we must handle on our side: we cannot always read the day of an all-day
window from its edge. Planner stores an all-day window as two instants, and the write paths anchor
"midnight" differently:

```
HR, approved leave              UTC midnight, with the leave's zone stored on the rule
our own form (section 10)       midnight of the subject's zone, which it also writes as the rule's zone
planner's date-specific editor  since #8110: midnight of the rule's declared zone;
                                rows written before it: midnight of the server it ran on
```

Two hours of difference push the start into the previous UTC date, so "the UTC date of the start"
is right for a leave and wrong for an inspection entered from our form in Warsaw. The rule
therefore recognises the anchor instead of guessing it, trying the zones in this order:

- **a window whose both ends are midnights of one known zone** — first the rule's own declared zone
  when it resolves (every rule planner's editors wrote since #8110, and every rule our form
  writes), then the subject's, UTC (every HR leave), and the organization's (a planner editor on a
  server set to the company's zone, before #8110) — covers exactly the dates between them, in any
  zone and across a clock change;
- **a window of whole days anchored to none of them** — a server in yet another zone, a foreign
  writer: each 24-hour piece of it, counted from its start, is one day, and that day is the date of
  the piece's **middle**, read in the subject's zone. The middle of a day-long piece sits at noon
  of the zone whose midnight anchored it, so it lands on the right date unless the subject is
  twelve hours or more ahead of that zone, or more than twelve hours behind it;
- **a window with real hours** (any other length): its days are all the calendar days in the
  subject's zone that it touches. A window from 23:00 to 01:00 blocks both days.

This works because the expansion function hands the window over as stored, start plus duration, together
with its rule's zone, and does not snap it to a UTC day (section 5).

A reservation conflicts with a window when one of the reservation's dates is a date of the window.

Examples, for a subject in Warsaw in summer (UTC+2):

```
HR leave for Monday              Mon 00:00Z – Tue 00:00Z        UTC midnights          → Monday
our form, inspection 1 June      31 May 22:00Z – 1 Jun 22:00Z   Warsaw midnights       → 1 June
planner editor, server on UTC    1 Jun 00:00Z – 2 Jun 00:00Z    UTC midnights          → 1 June
two-day window at UTC midnight   Mon 00:00Z – Wed 00:00Z        UTC midnights          → Mon, Tue
server in New York               1 Jun 04:00Z – 2 Jun 04:00Z    no known anchor; middle 1 Jun 16:00Z → 1 June
```

Reading the start date in UTC would have given 31 May for our form. Treating the two-day window as
real hours would have blocked Wednesday too, because it ends at Wednesday 02:00 local. And a Monday
leave from HR lands on Monday even in Auckland, because its UTC anchor is recognised — the middle
rule would have put it on Tuesday there.

The rule needs no new column and no change in planner beyond the expansion function. Its limit is only the
fallback: a window anchored to the midnight of a server none of the known zones owns — in practice
an all-day entry written before #8110 by a server in a third zone — for a subject twelve hours or
more ahead of the zone of the server that wrote the entry, or more than twelve hours behind it. Such a window lands on the neighbouring day.
Under `advisory` that shows a block one day off. Under `reject` (section 9) the shifted block can
also refuse a write on the neighbouring day, while the day the entry meant is not blocked. This is
a documented limit of phase 1, kept as a corner case (P11, P15 of section 21); the workaround is to
save the old entry again in planner. Since #8110 the declared zone answers every rule planner's editors write;
the rest of the list stays for HR leaves, which are stored at UTC midnight, and for rows written
before #8110, which planner does not re-anchor.

## 9. Conflicts and coverage warnings

### What a conflict is

Two reservations of the same subject that overlap in time, or a reservation that falls into its
unavailability window. Planned and active reservations count — completed, cancelled and no-show
ones free the slot.

A conflict concerns a pair, and detection is symmetric — it does not matter which was written
second. The write outcome is not symmetric: in reject mode the one who writes later loses.

### A pure function computes it

The engine gets lists of intervals and returns a list of conflicts. No database, no framework.
The same code runs on the server and in the browser, so a conflict is visible already while
dragging a bar on the timeline, before the write.

### Two paths

```
read     the view recomputes conflicts every time the timeline is shown
push     after a write an event goes out; notifications are made from it
```

**Writes that change occupancy.** One list, used by the push path here and by the lock below:

```
create with a start date        a new bar
place                           an unplaced reservation gets dates
unplace                         a placed one loses its dates; the window is freed
move, resize                    the window changes
update with new participants    a subject joins or leaves the window
status change that reopens      completed or no_show back to planned or active
status change that closes       the window is freed
target change of a placed one  the window is recomputed in the new target's zone (7.1)
form save                       any of the above in one command (section 12)
compound Save of the edit mode  many moves and resizes in one command (section 11)
undo of any write above         the window is restored as it was
```

The push path is triggered by every write on that list. Each one recomputes the subjects of that
reservation — for a participant change, the old and the new ones.

Unavailability windows are written by other modules — HR when a leave is approved, an employee on
their own screen, and also our own form, which sends the write straight to planner (section 10).
None of these writes passes through our server, and only some of them announce themselves with
an event. So the source of truth about conflicts with unavailability is the hourly scan described
below: it computes them from scratch for the coming period and reports the ones that were not
there before. Where planner does send a rule-change event, the module subscribes to it, computes the
subject's conflicts with that window at once and reports the new ones through the same table of
reported conflicts the writes and the scan use (below), so an HR leave that clashes with a
reservation is notified in seconds and the scan does not report it a second time. The subscriber
also emits `bookings.booking.changed` for the subject, so an open timeline refetches its rows. Three
reporters — the write, the subscriber, the scan — and one table that decides what is new. Today the
events are:

```
staff approves a leave               planner.availability_rule.created, one per rule; deleted on undo
planner weekly schedule replaced     planner.availability_rule_set.updated, and only when the
                                     schedule edited is a rule set, not a person's or a resource's
planner single rule or date editor   no event — the rule commands emit none, and the route does
                                     not re-emit for a command-backed write
our own form                         no event — it writes through the same rule command
```

So for most windows written outside HR the scan is the only trigger, and the design does not
assume otherwise. After a window is written from our screen, the browser asks our conflict read for that subject,
so the dispatcher sees the effect at once, without waiting for the scan.

### When we compute

In every mode, inside the write's transaction, under the locks, before the commit (below). Under
`reject` and `confirm` that is the only place a refusal can still happen. Under `advisory` nothing
is refused except by a `blocking` interval of a product source (section 20), and computing there costs nothing extra — the locks are already held — and it makes the
list in the response exact: a conflict computed after the commit would no longer be under the lock,
and a parallel write could change it in between. Conflicts with unavailability are computed in the
same step: under `reject` they refuse the write for the time it adds, under `advisory` they come
back in the response, and under `confirm` they are warnings to confirm. The unavailability windows themselves come from planner, outside our locks — a window
written a moment later is caught by the next read or the scan.

The same recomputation after a write decides what happens to open notifications. When a
subject of the written reservation has no reported pair left, its conflict notification is removed
for every recipient (section 12). Placing or closing a reservation does the same for the
coverage gap notification of its target, when the target has no other unplaced reservation
inside the threshold.

Not in the background on an event — background delivery can be delayed and retried, so there is
no certainty that anyone computed that conflict.

We compute on the committed state of the database, read from the module's own tables — never from
the full-text search index, which catches up with a delay and may not know a reservation from a
second ago.

### Warn or reject

An organization setting, not a rule in code.

```
advisory   the write goes through, the conflict is shown and reported    ← default
           (a `blocking` product source still refuses, section 20)
reject     a write that creates a conflict fails
```

**Rejection applies to two reservations overlapping and to a reservation in an unavailability
window.** Under `reject` a write that adds time onto a window of one of its subjects fails with
409 `booking_conflict`, the conflict's kind `unavailability`; under `advisory` it warns, and under
the `confirm` mode of phase 2 it asks for a confirmation. This is the product decision of
18 December 2026 (P6 of section 21), which follows the approved prototype (screen 3); version 4.5
and earlier said a window never refuses. Only the time the write adds counts, by the rule section
20 gives a `blocking` interval: a write that closes, cancels, unplaces or only frees time is never
refused, so a reservation that a window landed on later can always be repaired. A window is never
refused because of a reservation: a breakdown does not ask about the schedule, and planner's write
does not pass through this module, so a window entered after a reservation is reported as a
conflict in every mode (section 10).

**When the windows cannot be read** — `planner` unreadable, or the subject's provider module
disabled or the provider switched off in the settings (section 6) — a schedule that cannot be read
is not taken as free. Under `reject` a write that adds time for such a subject fails, as a known
window refuses it (P6), with 503 `unavailability_unknown`, which names the subjects and carries no
dates; the visit example refuses the same way, with 503 (`visitAvailabilityGuard.ts:157-163`). Only
the added time counts here too, so a cancel, an unplace, a close or a shortening resize passes.
Under `advisory` the write passes, and its answer carries, for each such subject, a conflict of kind
`unavailability` marked `unknown`, so a dispatcher can tell "checked and free" from "not checked".
In both modes the rows stay marked as unknown. A write under `reject` that meets both a known
window and windows that cannot be read — two participants, one on leave and one whose provider is
switched off — fails with 503 `unavailability_unknown`, not 409, as the visit example answers when
a subject is unknown (`visitAvailabilityGuard.ts:157`). The `confirm` mode is left to phase 2: its
specification decides whether a write whose windows cannot be read is put on the list to confirm.
This is the product decision of 21 December 2026 (P17 of section 21). An organization that switches the built-in `unavailability` source off
(section 20) has chosen not to check unavailability at all: no window is asked for, none counts and
no write is refused or warned for one; the settings screen says so next to the switch.
One exception, in every mode: a `blocking` interval of a product's occupancy source (section 20)
fails the write with 409 `booking_conflict`, the conflict's severity `blocking`.

When dispatching equipment a person decides, hence `advisory` as the default. When booking visits
a second person for the same slot must be refused, hence the second mode.

The mode has two levels: a default for the organization and exceptions for chosen subject
categories. A clinic sets `advisory` as the default and `reject` for the "doctor" category — two
visits with the same doctor fail, two jobs for the same portable ultrasound only warn, and a visit on the doctor's day off fails too. When a
reservation has several participants from different categories, the stricter mode applies to the
whole reservation — to every conflict of it, overlaps and windows alike, of any participant.
Splitting by reservation type, not subject, does not change the data model and can come later.

### Kinds of conflict

```
overlap                  two open reservations of one subject          by mode: warns, needs confirmation, or blocks
unavailability           a reservation in a window from planner        by mode, for the added time: warns, needs confirmation, or blocks
outside_working_hours    phase 2: outside the subject's hours (18)     warns; needs confirmation under confirm
product kinds            from a product's occupancy source (20)         by its severity: warns (confirm under confirm), or blocks in every mode
```

An overlap is shown in one of two ways, because they ask different things of the dispatcher. A
subject **needed at several targets** at once — the excavator on two sites — is a planning error
and is shown first. A subject **booked more than once for the same target** is usually a duplicate
entry. Both rank above **booked while unavailable**. The kind in the answer stays `overlap`; the
label is computed from whether the other side's target is the same.

### Confirming warnings

Phase 2 adds a third mode, `confirm`, set the same way — as the default or for chosen categories.
The two modes of phase 1 keep their meaning:

```
advisory   the write goes through, warnings are shown and reported            phase 1
           (a `blocking` product source still refuses, section 20)
reject     an overlap or unavailability fails; every other warning only warns phase 1
confirm    a write with any warning goes through only when a user confirms     phase 2
           them, with a reason
```

When a reservation has participants under different modes, the strictest applies, in the order
advisory, confirm, reject. Under reject, warnings other than an overlap or unavailability still only warn — reject
does not inherit confirm. "Any warning" under confirm means the module's own kinds and the
`warning` intervals of a product's occupancy source (section 20); a `blocking` interval is never
confirmed, it refuses the write in every mode.

Under `confirm` a write that produces warnings fails with their list. The user, who must hold
`bookings.override_conflict`, confirms that exact list and gives a reason; the write carries the
list back, and the server compares it with what it computes in the transaction. When the lists
differ — someone booked the slot a second earlier — the write fails again with the new list. The
encrypted reason and identifier/comparison-only confirmed list are stored on the reservation
(7.1); display names and personal reasons are not copied into that snapshot. Because the comparison must see
the committed state, `confirm` computes all warnings before the commit, in the transaction and
under the same locks as `reject` (below). A clinic sets `confirm`, so a
visit outside the doctor's hours needs a deliberate decision; a dispatcher keeps `advisory`.

Under `confirm` an overlap is a warning like the others and can be confirmed. Under `reject` it is
a refusal that no confirmation lifts, because reject is there exactly for slots that must not be
shared.

### The lock under reject

A check before the write is not enough on its own: two parallel writes check "free?" before
either commits, and both pass.

So under `reject` and `confirm` the check and the write go in one transaction, preceded by a lock
on the subject. Every write on the list of writes that change occupancy (above) takes it — not
only place, move and resize: a create with a date, a participant change, a reopening status change
and an undo can each put a second reservation into a slot. One shared write path takes the locks,
checks and writes, so no command can skip it. Writes that only free a slot — closing —
take the lock too, so a parallel check never reads a half-written state. Under `advisory` the
locks are taken as well, and the conflicts are computed under them (When we compute, above). The lock is a Postgres transaction-scoped advisory lock whose key is the text
`bookings.subject:{subject id}` hashed to a number; it is released by the commit or the rollback.
When a reservation has several participants, we take the locks in a fixed order, by subject
identifier — otherwise two parallel writes could deadlock.

Every reservation write also locks its target first (`bookings.target:{target id}`), placed or
not, and always before the subjects, so the order is the same everywhere and two writes can never
deadlock. Deleting a target and changing its zone take the same lock, then count its open
reservations. This closes a race: without it, a reservation created between "any open
reservations?" and the soft delete would land under a deleted target. A write that changes the
target — an update with a new target — locks both, the old and the new, in identifier order,
before the subjects; otherwise a parallel delete of the new target could slip in between. The
compound Save of the edit mode locks every target and subject it touches, targets first, each
group in identifier order. An exclusion
constraint at the database level would handle this without a lock, but it needs a database
extension that no module migration in Open Mercato has created so far — that is a platform
decision, not a module one.

Where this code lives matters. Command handlers on the platform do not run inside a transaction
by themselves; a transaction exists only where the handler opens one. So the lock, the overlap
check and the write are phases of that shared write path, inside each command's own atomic block — the
platform's atomic flush with the transaction option on — not a command interceptor, which runs
before the handler and outside any transaction. The platform has `withAdvisoryXactLock` in
`@open-mercato/shared/lib/db/advisoryLock`, but it forks an independent entity manager and commits
its own transaction. Calling it separately for each target or subject would release those locks
outside the booking transaction. The ordered multi-key lock set therefore stays on the command's
existing transaction and entity manager, using parameterized transaction-scoped advisory-lock
calls. The folder hierarchy of `documents` checks the transaction first. Our lock code follows
that assertion: it verifies that it runs
inside a transaction and fails otherwise, because a transaction-scoped lock taken outside a
transaction is released at once and guards nothing, so that assertion is what catches a lock taken
in the wrong place.

### Coverage gap warning

A reservation can exist without dates — it is a commitment that has no window yet. When few
working days are left until the expected start and the reservation is still unplaced, the module
emits a signal "in X days". The settings say what X should be.

This applies only to planned and active reservations. A closed one needs no subject, so it does
not warn.

It is a warning, not an action. It blocks nothing and assigns nothing by itself.

A deadline that has already passed is a separate state. "In −2 days" means nothing; the
reservation is then overdue, and that is how we show it. "Overdue" is stored as a state of its
own, not as zero — zero already means "the expected start is today" — so the change from 0 to
overdue is a change the scan sees. An overdue reservation gets one signal — when it becomes
overdue — and the scan does not repeat it
until someone places or closes the reservation. Placing clears the "last reported warning"
column.

A pure function computes this: it gets the expected start, today's date, the working calendar and
the threshold, and returns the number of working days to the deadline. The calendar comes in as
input data, not as a dependency — so the same function runs on the server and in the browser.

How the days are counted: today counts as a day left when it is a working day, the expected start
day itself shows 0 days and is not yet overdue, and the reservation becomes overdue the day after.
A reservation placed later than its expected start is not overdue — it has dates — but its card
says "starts N working days late".

The warning has two paths, like a conflict:

```
read     the screen computes "in how many days" every time it is shown
push     once per local day of each target zone the scan emits an event for those whose state changed
```

For conflicts the scan replaces the events that planner does not send. For coverage gaps it is
the only possible trigger: the reservation lies untouched, and the deadline comes closer by
itself. On Monday six working days are left, on Tuesday five, and it is Tuesday that has to emit
the signal, although nothing happened in the system.

The scan does one more thing: it turns the counter for someone who has had the screen open since
yesterday: for each zone whose day turned over it emits `bookings.booking.changed` (section 12), the
screen refetches, and "in 3 days" becomes "in 2 days" without a refresh.

It is started by the platform's job scheduler: one system-level entry, shared by the whole
installation, puts a job on the queue, and the module's background worker walks through all
organizations one by one. The entry is registered from the module's `seedDefaults` hook with a
fixed UUID (section 5), so repeated runs do not create duplicates. It is system-level with no tenant, so it does not
count against the scheduler's per-tenant limit of active entries — and an organization added
later has nothing to be forgotten. Walking the organizations is the worker's job, not the
scheduler's. The scan itself computes within one organization, because the working calendar and
the threshold are its settings; inside it, days are counted per target zone (below).

The entry fires every hour, and the worker keeps a watermark per organization **and per time zone
used by its targets** (`bookings_scan_state`, 7.5). For each zone it computes today's date there and
compares it with the last date it processed in that zone; when they differ, it processes the
reservations of the targets in that zone and stores the new date. So every place of work gets its
new day within an hour after its own midnight — a site eight hours ahead is not eight hours late,
and a site behind the head office is not a day late. A missed or late tick delays a zone's day by an
hour instead of skipping it — this matters, because the coverage warning has no other trigger.

**One run per organization at a time.** Two workers, or a run longer than an hour, must not process
the same organization twice — that would send each signal twice and write the watermark twice. So
the run of one organization holds a transaction-scoped advisory lock on `bookings.scan:{organization
id}`, taken with a try-lock: a second worker that cannot take it skips the organization instead of
waiting. Inside the lock the worker reads the watermark again and skips when it is already today's.
The worker runs with a concurrency of one per queue as well, so the normal case never contends.
The run collects its signals while it holds the lock, commits, and only then emits events and
notifications — side effects fire after commit, as everywhere in the module (section 15).

Inside a run, each reservation is judged against today in its own target's zone: a deadline belongs
to the place of work.

The scan does not emit signals blindly. It computes the state for today and compares it with the
"last reported warning" column on the reservation. The signal goes out only when the number of
days has changed, and the same column is then overwritten. Otherwise the same warning would go
out five days in a row.

**Reported conflicts are recorded, not inferred from time.** A rule based on timestamps cannot
tell what was already reported: a leave approved at 10:00 and a reservation placed into it at 11:00
were reported by the 11:00 write, yet the next scan sees a rule newer than its last run and would
report it again; and a window written beyond the ninety-day horizon is older than the last run by
the time it enters the horizon, so it would never be reported at all. So the module keeps
`bookings_reported_conflicts`: one row per participant and per thing it collides with — the other
reservation, or the unavailability rule and the start of the window — with the instant it was
reported. The write path, the planner subscriber and the scan each report a conflict only when its
row is missing, and write the row when they report. A write removes the pairs of the subjects it touched; the scan
removes only pairs inside its horizon; a subject's notification goes when no pair of it is left
(below, and section 12). This is the same idea as the "last reported warning" column of
the coverage warning, kept per pair because a conflict is a pair.

So a conflict reported yesterday — by a write, the subscriber or the scan — is not reported again the next
morning, and a conflict that enters the horizon late is reported on the day it enters.

This matters for dismissal. The notifications layer merges a repeat into an existing notification
only while that one is unread, read or actioned; a dismissed notification is not merged, so a
second report would bring it back. Reporting each fact once is what keeps a dismissed notification
dismissed. The event still carries a grouping key, so repeats that arrive while the notification
is open merge into it (section 12).

The scan also removes what is no longer true, but only what it can see. It removes a reported pair
whose other side lies inside its horizon and no longer clashes; a pair beyond the horizon — a
reservation placed into a leave 120 days out, reported by the write — is left alone, because the
scan does not look there and "nothing found" would be a false clean. A write removes the pairs it
re-checked and found clean — of the subjects it touched, at any date. A coverage gap notification goes when its target has no
unplaced reservation inside the threshold. A subject's conflict notification goes when it has no
reported pair left. A leave cancelled in HR or a bar moved away inside the horizon clears the
dispatcher's list by the next scan at the latest; beyond the horizon it clears when the pair enters
the horizon or when a write touches the subject. A write on our side clears it at once.

The scan looks ahead over a fixed horizon: for unplaced reservations up to the warning threshold,
for conflicts with unavailability the next ninety days. The timeline screen opens on a shorter
range (section 11); the two numbers are independent. Nothing beyond the horizon is scanned; it enters the horizon on a later day. The same run computes
conflicts with unavailability over that horizon no matter whether an event about the window
change arrived.

There is one rule and it is computed in one place: the same code feeds the screen and the scan.

## 10. Unavailability

### Where it lives

In `planner`, in one table of rules for all subjects — team members, resources and schedules
(section 5). The reservations
module creates no unavailability table of its own and copies nothing from there; the label table
of section 21's second question, if the maintainer accepts it, would keep a label for a rule
planner holds, never a window.

This is different from the working calendar: the calendar says when the whole company works,
unavailability concerns one subject.

### Who writes it

```
HR, approved leave            the rule is created by itself, with no part from our module
the employee on their own     the "my availability" screen in the HR module
our screen                    service, inspection, equipment breakdown
```

The third path is ours: the module has its own unavailability form, because otherwise it would
not be self-sufficient — entering an excavator inspection would need a trip to another module.
The write goes to the same table in `planner`, where unavailability lives. We do not create a
second place for the same information.

We learn about writes outside our screen from the scan, and — where planner sends an event — at
once (section 9).

Writing unavailability is subject to the permissions of the availability schedules, not ours. In
practice this means a person with planner's right to manage other people's availability writes it
— by default the administrator; a dispatcher who should enter inspections gets that planner right
on their role. Without it the form is not offered (US-C7), even to a user who manages reservations.

The form takes whole days only — from and to, both inclusive, today by default — and is written as
one one-off rule from the subject zone's midnight to the midnight after the last day (section 8).
The reason is optional and comes from planner's own dictionary of unavailability reasons for the
subject's type, so reasons are the same everywhere; the note is at most 200 characters, as planner
allows. Only subjects in use are offered. Hours come with phase 2.

The write itself does not pass through our server. The form is ours, but the browser sends it
straight to the existing rule write endpoint. This way the same access check as always applies,
and planner's write side needs no change for it. The opposite version — a write through our
server — would require repeating planner's permission check on our side, and we do not want to
copy it.

The consequence for conflicts: our server does not see this write, so it cannot return conflicts
in its response. After a successful write the browser asks our conflict read for that subject and
range — a second request, the same screen. The notification about such a conflict is emitted by
the scan (section 9).

### How we read it

Through the provider plugins (section 6): for each provider one question about all its subjects
in the date range. The built-in plugins load planner's rules for the subjects and for the
schedules their own registry assigns them, and expand them with the function added to `planner`
(section 5). We ask in bulk — one display of the
timeline is dozens of rows, so asking about each one separately would be a waste.

We read windows as stored instants and date them in the subject's zone by the day-of-window rule of
section 8.

### What happens to it next

The intervals go to the conflict engine next to the reservations. A reservation that falls into
an unavailability window is a conflict, reported in both directions: on a reservation write, where
under `reject` it refuses the time the write adds (section 9); on a window write, in the second
request from the screen, where it is only reported, because planner's write does not pass through
this module; and in the scan (section 9).

On the timeline, windows are the background of the subject's row, so the dispatcher knows the slot
is taken — for a user with window access: `planner.view` and the registry's view feature next to
`bookings.view` (section 5). Without it no window is drawn and "hide unavailable" is not offered; a write is still checked against
the windows (section 9). A window is labelled "Unavailable" (P2 of section 21). The owners decided
that the reason picked in this form is shown instead, while the reason of a leave from `staff` is
not (P3); how the module may keep that reason without going against decision 1c is a question to
the maintainer in section 21. Until it is answered, every window reads "Unavailable", and planner's
reason column is never read (section 5).

## 11. Timeline

### Why not the ready component

`@open-mercato/ui` has a ready calendar view for day, week and month, built on a calendar library
that is already a dependency of that package. It does not fit here for two reasons.

**It lacks what a reservation timeline needs:**

```
one row per subject across many days   the base of the view; the wrapper in `ui` exposes no
                                       resource axis at all, and the library underneath can
                                       show resources only as columns within one day
dragging and resizing existing bars    the dispatcher moves and extends existing bars
smooth zooming of the scale            from a few days to a few months
staying smooth with thousands of bars
```

**It counts days in the browser's zone.** Expansion of recurring entries uses local date methods,
so "every Monday" means Monday for whoever is looking. This contradicts the rule from section 8
that the owner's zone decides the day, never the viewer's: two people in different zones would see the same entry
on different days. Reconciling this would mean rewriting that code.

So the timeline does not use the ready view, and phase 1 leaves the ready view untouched. Phase 2
uses it for a different screen and needs one additive change in it (Calendar view, below).

### What we build

A light component fed by properties, with no knowledge of the domain. It knows nothing about
reservations, subjects or any module: it gets rows, bars, days to grey out, and labels.

Bars are changed in an **edit mode**, not one drop at a time. "Edit" turns the timeline into a
draft: moves and resizes stay in the browser, changed bars are marked, and the conflict engine —
the same pure function as on the server — shows the effect of each drop at once. "Save" sends the
whole draft as **one compound command**, `bookings.bookings.apply_changes`: a list of moves and
resizes. It takes the locks of every touched target and subject in the fixed order, checks each
change against the state the earlier ones leave, applies the ones that pass and refuses the rest,
and answers per change. Accepted changes are one undo entry — undo restores all of them together —
and produce one `bookings.booking.changed` event listing the reservations, so twenty open screens
refetch once, not once per bar. Refused changes stay marked in the draft with their reason; the
dispatcher fixes or drops them and saves again. Undo after a partly refused Save restores only what
was saved. "Discard" drops the draft. Open screens also wait a moment after an event before they
refetch, so a burst of events from several users becomes one read. A dispatcher reshuffling a week
tries several arrangements before committing one, and others should not see the half-done plan.

The screen opens on two days back and a week in total, with a range picker for any range up to 366
days and a reset to the default. A dispatcher reads the coming days bar by bar, and ninety day
columns of a readable width do not fit a screen; the scan's ninety-day horizon (section 9) is a
separate number.

One row is one subject, reservations are bars, conflicts are marked, free days in the background.
Completed and no-show bars stay, greyed as done, so the dispatcher sees what really happened;
cancelled ones are not drawn. A subject not in use is shown only when it has a bar in the range.
Rows are sorted by category name, then by subject name, with subjects without a category last.

The reservation card offers only what fits the bar's state: a bar with a conflict gets Edit and
Cancel, not inline changes, so the conflict is decided in the form where its other side is shown;
a closed bar gets Reopen, except a cancelled one.
A reservation with several participants is one bar in each participant's row; dragging any of
them moves the whole reservation. Day scale now, hourly later — with no data change, because we
store dates as instants anyway.

### `vis-timeline`: the dependency request

This subsection was written so a maintainer could answer yes or no. Adding a production dependency
is an "Ask First" item of the root `AGENTS.md`, and the review that merged this document excluded
"the dependency/architecture choices still gated in §21/§26" from its approval (pkarw, review of
#8063). The review of 17 December 2026 answered yes (decision 6 of section 21): the dependency is
accepted with the provisional budget below, and step 9 reports the built chunk against it
(section 22).

**The request.** Accept `vis-timeline` and the packages it needs as production dependencies of
`packages/bookings` — of that package only — loaded lazily on the timeline screen and imported in
one file.

**Why this library.** It gives everything from the list above out of the box, including the hourly
scale phase 2 needs. The choice is verified, not theoretical: we have already built the full
timeline on it — subject rows across days, dragging and resizing bars, zooming — in a client
project on Open Mercato.

**The whole tree.** `vis-timeline` declares everything it needs as peer dependencies, so the
module's `package.json` lists each of them itself; nothing arrives unnoticed. As published on npm
on 17 December 2026, and compared with this repository's `yarn.lock`:

| Package | Version | Licence | Already in `yarn.lock` | Minified and gzipped |
|---|---|---|---|---|
| `vis-timeline` | 8.6.0 | Apache-2.0 or MIT | no | 121.3 KB, plus 3.6 KB of styles |
| `vis-data` | 8.0.6 | Apache-2.0 or MIT | no | 38.2 KB |
| `vis-util` | 6.0.3 | Apache-2.0 or MIT | no | 42.6 KB |
| `moment` | 2.31.0 | MIT | yes — a declared dependency of `react-big-calendar`; Open Mercato's own code does not import it | 19.4 KB without locales |
| `xss` | 1.0.17 | MIT | no; it brings `cssfilter` (new) and `commander` 2 (already present) | 7.6 KB |
| `@egjs/hammerjs` | 2.0.17 | MIT | no; it brings `@types/hammerjs` (types only) | 7.6 KB |
| `propagating-hammerjs` | 3.0.0 | MIT | no | 2.2 KB |
| `keycharm` | 0.4.0 | Apache-2.0 or MIT | no | 1.6 KB |
| `component-emitter` | 2.0.0 | MIT | no | 0.7 KB |
| `uuid` | 11.1.1 in the repository | MIT | yes — inside the range the library accepts | already shipped |

Where a package offers two licences we take MIT, the licence of Open Mercato. No package of the
tree has a copyleft or a commercial licence.

**Bundle size — an estimate, not a build.** The per-package numbers above are each package's
whole published minified file. The library uses only part of `vis-data` and `vis-util`, so the
numbers do not add up to what a build ships. The best single number available without a build is
the library's own standalone file, which holds the whole tree once: **157.7 KB of JavaScript and
3.6 KB of styles, gzipped — about 161 KB.** That file also contains the library's second
component, the 2D graph, which this module does not use; how much of it a bundler drops is not
known until the screen is built.

*How the numbers were obtained*, so that anyone can repeat them. On 17 December 2026 each package
was downloaded as its published tarball from `registry.npmjs.org` at the version in the table
(`vis-timeline-8.6.0.tgz`, sha1 `abf5bc7da4f2a460c9b5fd6fc20d9022c50880c5`, as the registry lists
it). No bundler was run and nothing was minified by us: the numbers are the minified files the
packages ship, compressed with `gzip -9` and counted in bytes with `wc -c`; 1 KB is 1,000 bytes.

```
file in the tarball                                        bytes     gzip -9
vis-timeline  standalone/esm/vis-timeline-graph2d.min.js   554,525   157,742   whole tree inlined
vis-timeline  styles/vis-timeline-graph2d.min.css           19,837     3,640
vis-timeline  peer/esm/vis-timeline-graph2d.min.js         427,925   121,273   the library alone
vis-data      peer/esm/vis-data.min.js                     105,042    38,171
vis-util      peer/esm/vis-util.min.js                     122,190    42,700
moment        min/moment.min.js                             60,887    19,409
xss           dist/xss.min.js                               31,948     7,564
```

The remaining rows of the table — `@egjs/hammerjs`, `propagating-hammerjs`, `keycharm`,
`component-emitter` — were measured the same way on the single file each package ships. What this
does not tell: the size of the chunk Open Mercato's own bundler produces, with its own
minification, tree shaking and whatever it shares with other chunks. That number exists only after
step 9 builds the screen.

The estimate is above the 150 KB this document budgeted for the timeline chunk before anything was
measured (section 24). So the request comes with a corrected, **provisional budget: at most 170 KB
gzipped for the lazy timeline chunk, the whole tree included** — the estimate plus about five per
cent. Step 9 replaces the estimate with the bundle check on the real build and reports the number
on its pull request; if the built chunk is above 170 KB, the budget and the library go back to the
maintainers before the screen merges. The rest of the application is unaffected in either case: no
other chunk may contain any of these packages.

**What it costs to keep.** `moment` is in maintenance mode and is a second date library next to
`date-fns`. It stays inside the timeline chunk; the module's own date arithmetic goes through the
`date-fns` adapter of section 8 and never through `moment`. `xss` is in the tree because the
library sanitizes HTML passed as bar content; the adapter passes plain text labels only.

**How it is contained.**

- *Loaded lazily* — the library code is downloaded only when the timeline screen is opened. Core
  guards its own heavy libraries with a test (`lazy-heavy-libraries` in `@open-mercato/ui`) and a
  client-boundary script; the module adds its own import-boundary test of the same kind, failing
  when any package of the tree is imported outside the timeline file, and passes the
  client-boundary script.
- *Closed in one file* — the timeline component gets rows, bars, days and labels through
  properties and does not know what draws it. Swapping the library is replacing one file, not
  rewriting the view.
- *Not in other applications* — an application that does not enable the module does not install
  its package, so it gets none of the tree.

**The alternative.** We compared the timeline libraries a resource axis could stand on (npm and
the projects' repositories; the comparison is of October 2026, with the versions of `vis-timeline`
and `react-big-schedule` re-read on 17 December):

| | `vis-timeline` (requested) | `react-calendar-timeline` | `react-big-schedule` | `planby` | FullCalendar resource timeline |
|---|---|---|---|---|---|
| Licence | Apache-2.0 or MIT | MIT | MIT | custom; redistribution forbidden | Premium: paid commercial or non-commercial |
| Latest release | 8.6.0 | 0.30 only as beta; last stable 0.28, 2022 | 10.2.1 | 2.1.0 | 6.1.22 |
| React and design system | imperative library behind one adapter file, styled with our tokens | React components | React components | React, Emotion styles | own renderer, React wrapper |
| Dragging and resizing bars | both | move; resize per item | both, through `react-dnd` | some features only in the paid edition | both |
| Time zones | through `moment` | through `dayjs` | through `dayjs` | through `date-fns` 2 | built in |
| New packages | the tree above: ten not in the lockfile | `dayjs`, `interactjs` and three small ones | eight not in the lockfile: `rrule`, `react-dnd`, its HTML5 backend, `dnd-core`, three `@react-dnd/*` helpers and `redux` 4 next to the 5 already there; `dayjs` is already in the lockfile | `@emotion/*`, `date-fns` 2 next to Open Mercato's 4 | the premium packages |
| Performance with thousands of bars | measured in the client project | not measured | not measured | not measured | not measured |

`planby` and FullCalendar Premium are ruled out by their licences, and `react-calendar-timeline`
has had no stable release for years. The one real alternative is **`react-big-schedule`**: MIT, a
React component, actively released. Its tree is about the size of the requested one, not clearly
smaller. Version 10.2.1, read from the registry and from its tarball on 17 December 2026, declares
four dependencies — `dayjs`, `rrule`, `react-dnd` and `react-dnd-html5-backend` — and `react` and
`react-dom` as peers; resolved one level further that is eight packages the lockfile does not
have, against ten for `vis-timeline`. It does not depend on `antd`: neither its `package.json` nor
the imports of its built files name it. Its date library, `dayjs`, is already in the lockfile, as
`moment` is. Against it: it is untried here, its performance with thousands of bars is not
measured, it would bring a second version of `redux`, and its size has not been measured at all —
it ships unbundled modules, so there is no single file to weigh. Building the timeline on the calendar library `ui`
already has is not an alternative: a row layout, dragging of existing bars and zooming next to it
is a timeline engine written from scratch — more code than the whole component on `vis-timeline`.

**If the built chunk does not fit.** The answer was yes, with the budget provisional. Should step 9
show that the chunk cannot be brought under it, the adapter file is the only thing that changes:
we would build the same component on `react-big-schedule` and bring its measurements — bundle size
and a load test with thousands of bars — to the maintainers. Steps 1–8, the customer tab and the
extension points of the forms and tables do not depend on it.

### On duplicating logic

The `customers` module has three pure functions that at first sight overlap with what a
reservation timeline needs: detecting overlapping entries, packing them into columns, and
snapping to a grid while dragging. We checked each one.

```
packing into columns     about columns within one day in a day calendar
                         here every subject has its own row — does not apply

snapping to a grid       computes position within a day, in browser time
                         our scale is daily, and we avoid browser time

overlap detection        the shared core is about twenty lines
                         the rest assumes a conflict is a shared user
                         and knows nothing about unavailability windows
```

So we write our own overlap detection — the fourth in the platform, but it is about twenty lines
of a pure function that, besides reservations, knows unavailability windows and does not assume
that a conflict is a shared user. Extracting the shared core into `shared` and wiring the
`customers` calendar to it makes sense to us — as a separate change, with its tests, not as a
condition of phase 1.

### Calendar view

Phase 2. The timeline answers "who is busy when" across many subjects. A receptionist asks a
different question: "what does Dr Smith's day look like" or "when is Peter coming". So phase 2 adds
a calendar view — day, week, month and agenda — for one subject or one target, next to the
timeline, on the same reads.

It is built on the ready calendar view of `@open-mercato/ui`. The two reasons that rule it out for
the timeline do not hold here: the view shows one subject, so it needs no row per subject, and
reservations are not recurring entries — the server sends ready instants, so the browser expands
nothing. What remains is showing those instants in the view's zone rather than the viewer's. A
view has one zone: a target's view uses the target's zone, a subject's view the subject's zone.
Entries of targets in another zone sit at their true instants in the view's zone and carry their
own zone on the label, so a 09:00 London visit and a 09:00 Warsaw visit of the same doctor never land
on the same slot. Here the component falls short today: it takes a time zone, but uses it only to format the
times on labels; it puts entries into days by the browser's local date. A visit at 23:30 in Warsaw
would then sit on the next day for a viewer in London.

So phase 2 includes a change in `@open-mercato/ui`, larger than one line: today the schedule view
passes its zone only to the toolbar, the calendar underneath never receives it and is not exported
from the package, and both the grid and the recurrence expansion bucket by local date getters. The
change threads the zone into the calendar, buckets entries by it, falls back to the browser's zone
when none is given — so existing callers see no difference — and exports the calendar. It is
additive and comes with its own tests. The same change lets a caller drag an existing entry,
through the drag-and-drop addon that ships inside the calendar package `ui` already depends on — no
new dependency; without a drag handler the view behaves as today. The calendar library knows no
zones: bucketing by a zone means it draws shifted local times. So the view converts back before it
calls the handler: a drop is read as a wall time in the view's zone, and the handler receives an
instant, also across a clock change. In `bookings` the toolbar's zone switch is hidden, because the
view's zone follows from what it shows. Moving a reservation in
this view goes through the same move command as on the timeline.

This makes the `ui` schedule view the common base of the platform's calendars: `planner` uses it
today, `bookings` from phase 2. What it gains is generic — a zone, a drag handler that receives
instants, and the exported calendar — so any module can use it, the `customers` calendar included.
Business logic stays in each module. In `bookings` the view is extended through the module's
extension points (section 20): an injection spot on its toolbar and the replaceable reservation
card, the same ones as on the timeline.

**The `customers` calendar was checked as the base.** It is the platform's richest calendar, so we
looked at it first:

```
lives in               the customers module: the grids — day and week, month, agenda, the
                       event block — about 1,100 lines, typed to the CRM's own calendar item;
                       the rest, several thousand lines, is the CRM screen, editor and settings
                       logic; only general helpers come from ui
rows per subject       none — one person's day, week and month; resources only as a field
                       of an event
dragging               only drawing a new range; an existing event cannot be moved or resized
time zone              the grid shows the browser's zone; the zone is chosen per event in the
                       editor
entries                customer interactions, which need a customer; a reservation of an
                       excavator for a site has none
```

For the timeline it lacks what the timeline needs, as the `ui` view does. For the calendar view,
extracting its grids into `ui` means untying about 1,100 lines from the CRM's item type and teaching
them zones and moving existing entries — features they do not have — while `ui` already holds a
shared view that `planner` uses and that gains exactly those features here. So the shared base is
the `ui` schedule view. The `customers` calendar is not moved in this work: it keeps its behaviour
untouched, and moving it is the `customers` maintainers' change to make. Its meetings can still count as occupancy
through an occupancy source (section 20). Moving the `customers` calendar onto the same `ui` view
is possible once the view has these additions; it would be its own change, owned by that module,
proposed as a follow-up issue (section 21).

### Three levels of use

```
engine and calendar arithmetic   pure functions, imported without enabling the module
timeline component               fed by properties, no knowledge of the domain
ready board screen               works on the resources registry once the module is on and the zone is set
```

The consumer takes the level it needs.

## 12. Module surface

### What the module exposes

```
targets                      plain write and read through the route factory
subjects                     read and list through the factory; adding goes through the
                             provider plugin, because the record is created in its registry
                             (section 6)
reservations                 list, details, editing single fields; create takes one or more
                             participants
place / unplace / move / resize / change status
                             undoable commands; cancel is an alias of a status change
save                         the form's one save of a reservation, all or nothing (section 11)
apply changes                the edit mode's compound Save of moves and resizes (section 11)
timeline read                one request: subject rows, reservation bars, unavailability
                             windows and calendar state; paged by rows; filters: subject
                             category, only rows with a conflict, hide unavailable subjects
conflict read                conflicts of subjects in a date range, each with its kind and
                             the other side; the screen calls it after a window write
"unplaced" list              a separate, cheap read of reservations without dates
settings                     read and write
occupancy for other modules  a service available through dependency injection (below)
unavailability               no write endpoint of its own — the form sends the request to the
                             existing availability schedules endpoint
```

Later phases add:

```
calendar read                phase 2: reservations of one subject or one target in a range,
                             with the working windows of the subject (sections 11, 18)
services                     phase 3: the booking definition of a catalog product and its
                             requirements, through the factory (section 16)
free slots read              phase 3: starts at which one service, or several in order, have
                             every merged requirement free, on a grid, at most ninety days
                             (sections 16, 17)
service lines                phase 3: the reservation's write input takes its lines as an ordered
                             list; the reservation's answers return them (section 16)
pages                        phase 4: booking pages through the factory (section 19)
confirm / decline            phase 4: commands on a request from a page; not undoable (section 19)
public routes                phase 4: page, services, free slots and request, without login,
                             through the public request command (section 19)
```

### API contracts, phase 1

Every route is under `/api/bookings`, exports its OpenAPI description, validates its input with a
zod schema in `data/validators.ts`, and filters by tenant and organization. Lists take `page` and
`pageSize`, with `pageSize` at most 100.

| Method and path | Input | Answer |
|---|---|---|
| `GET/POST/PUT/DELETE /targets` | factory route: kind; for a person the link to a person in `customers`, for another target a name and an optional link | target rows with `updatedAt`; 400 `customer_required` for a person without a link |
| `GET/POST/PUT/DELETE /subject-categories` | factory route: name, icon, color | category rows with `updatedAt` |
| `GET /subjects` | factory list; filters: category, provider, in use | subject rows with `updatedAt` |
| `POST /subjects` | provider key; either a new record's fields or an existing record's id | the subject row; 409 `subject_already_added`, 409 `provider_record_orphaned` with the created record's id (section 6) |
| `GET /subjects/providers` | — | the registered providers |
| `GET /subjects/candidates` | provider key, search, page | the provider's records not yet on the list |
| `GET /bookings` | page, pageSize, status, target, subject, placed or not | reservations with participants and `updatedAt` |
| `POST /bookings` | target, participants (1–10, each subject and role), duration with unit, expected start, note, optional start date, idempotency key | the reservation and its conflicts |
| `PUT /bookings` | id, `updatedAt`, and any of: target, participants (the whole new list — this is how one is added or removed), expected start, note | the reservation and its conflicts |
| `POST /bookings/actions/place` | id, `updatedAt`, start date | the reservation and its conflicts |
| `POST /bookings/actions/move` | id, `updatedAt`, new start date | the reservation and its conflicts |
| `POST /bookings/actions/resize` | id, `updatedAt`, new duration | the reservation and its conflicts |
| `POST /bookings/actions/status` | id, `updatedAt`, new status | the reservation and its conflicts |
| `POST /bookings/actions/unplace` | id, `updatedAt` | the reservation, now without dates; 422 `booking_not_placed` when it has none, 422 `booking_closed` when closed |
| `POST /bookings/actions/apply-changes` | a list of moves and resizes, each with id and `updatedAt` | per change: applied with its conflicts, or refused with its code (section 11) |
| `POST /bookings/actions/save` | id, `updatedAt`, and any of: target, participants, expected start, note, start date, length — the form's one save | the reservation and its conflicts, or one refusal for the whole save |
| `PUT /subjects` | id, `updatedAt`, and any of: name copy refresh, category, zone, in use | the subject row; taking out of use as in section 6 |
| `GET /timeline` | from, to (at most 366 days), page and pageSize of rows, category, conflicts only, hide unavailable; includes the unplaced list's first page | rows, bars, windows, calendar state, conflicts, unplaced |
| `GET /conflicts` | subject ids (1–100), from, to (at most 366 days), optional reservation to leave out | conflicts per subject |
| `GET /bookings/unplaced` | page, pageSize | reservations without dates |
| `GET/PUT /settings` | the settings of 7.5, one section per save; the holiday list, the exception list, the source settings and the provider settings are sent whole and replace the stored ones | the settings; defaults when no row exists |

Lists page by `page` and `pageSize` — offset paging, the platform's own; its route factory has no
cursor paging. The bound is the organization's own rows: hundreds of subjects and targets, a few
thousand open reservations.

Command ids follow the existing command ids of the platform, `<module>.<entities>.<action>` with a
plural entity — `resources.resources.create`, `staff.team-members.create` — because interceptors,
the audit log and undo key on them; events use the singular entity, as the root guide says, and
features follow the existing ones, like `resources.manage_resources`. Commands:
`bookings.bookings.create`, `.update`, `.save`, `.place`, `.unplace`, `.move`,
`.resize`, `.change_status`, `.apply_changes`; `bookings.targets.create` / `.update` / `.delete`;
`bookings.subjects.add` / `.update`; `bookings.subject_categories.*`; `bookings.settings.save`;
later `bookings.services.*`, `bookings.pages.*`, `bookings.requests.create` / `.confirm` /
`.decline`. A reservation has no delete command; deleting exists only as the undo of a create.

The timeline answer, field by field — the screen draws from it alone:

```
range, today, wallClock, timeZone     the requested days, today and now in the organization's zone
calendar                              free weekdays and holidays, to grey out free days
rows[]                                subjectId, name, category (id, name, icon, colour), in use,
                                      provider key, card link, whether unavailability is known
bars[]                                reservationId, updatedAt, subjectId, from and to days, target id, name and
                                      colour, status, duration, expected start, note, conflicts[]
unavailability[]                      windowId, subjectId, from and to days — no reason of
                                      planner's (section 5); empty for a subject the
                                      user has no window access to (section 5)
canCreate, canWriteUnavailability,    what the current user may do and see on this screen
canSeeUnavailability
unplaced                              the first page of reservations without dates
paging                                page, pageSize, total rows
```

The conflict object, the same in every answer:

```
kind          overlap | unavailability | outside_working_hours | a product source's kind (20)
subjectId     the participant it concerns
window        from, to — the overlapping part
other         for overlap: the other reservation's id, its target's id and name
              for unavailability: the window's from and to — no reason of planner's
severity      warning | blocking
confirmable   true when the mode is confirm and a confirmation can lift it (phase 2)
source        for a product source's conflict: the source id (20)
unknown       true when the source could not tell; then kind is the source's and window the
              range asked
```

A conflict of kind `unavailability` on a subject the user has no window access to (section 5)
keeps its kind, `subjectId`, `severity` and `unknown`, and carries neither `window` nor `other`:
the user learns that the participant is unavailable during part of the reservation, never when.
This holds wherever the object appears — timeline bars, `GET /conflicts`, a write's answer and the
409 under `reject`. The "only conflicts" filter still keeps such a reservation, because it is the
user's own and it does collide.

Errors carry a stable `code` next to the translated message:

```
400 invalid_input            schema failed; the field errors are in details
400 subject_inactive         a participant is not in use
400 customer_required        a target of kind person without a link to a person in `customers`, or
                             a reservation for a person target whose link was cleared or whose
                             person was deleted in `customers` (7.4)
404 not_found                the record does not exist in this organization
409 booking_conflict         reject mode refused an overlap or an unavailability window, or a `blocking` product source refused
                             the write in any mode (20); details.conflicts is the list above
503 unavailability_unknown   reject mode refused the write because a participant's unavailability
                             could not be read for the time the write adds (section 9); details
                             name the subjects, never dates
409 confirmation_required    phase 2, confirm mode; details.conflicts is the list to confirm
409 settings_required        a write or the timeline read needs saved settings that do not exist yet (7.5)
409 idempotency_key_reused   the key was used with another payload (section 4)
409 optimistic_lock_conflict the record changed since the expected version; error `record_modified`,
                             currentUpdatedAt and expectedUpdatedAt — the platform's wire contract
422 invalid_transition       the status change is not in the matrix of 7.1
422 booking_closed           a write other than a status change on a closed reservation (7.1)
422 booking_placed           place on a reservation that already has dates (7.1)
422 booking_not_placed       move on a reservation without dates (7.1)
400 time_zone_required       a first settings save without a zone (7.5)
409 subject_in_use           undoing the addition of a subject that reservations already name
400 unknown_category         a policy exception for a category that does not exist (7.5)
409 target_zone_locked       a target's zone change while it has open placed reservations in working days (7.5)
409 target_in_use            deleting a target with open reservations; details carry their count
409 category_in_use          deleting a category used by subjects or a policy exception
409 subject_already_added    adding a registry record that is already on the list (section 6)
409 provider_record_orphaned the registry record was created but our row was not; details carry its id
400 unknown_source           a setting for an unknown source, or a severity for a built-in one (7.5)
400 unknown_provider         a setting for a provider key that is not registered (7.5)
422 service_unit_mismatch    phase 3: a line in another duration unit than the reservation's (16)
422 service_day_mismatch     phase 3: a line with another definition of a day (16)
422 service_currency_mismatch phase 3: a line priced in another currency (16)
422 requirements_conflict    phase 3: merged allowed subjects leave nobody, or a hand-picked
                             participant falls outside them; details name the requirement (16)
422 duration_too_short       phase 3: removing a line would leave less than one unit (16)
409 booking_paid             phase 4: a change to the lines of a paid reservation (16)
422 price_incomplete         phase 4: confirming with payment a reservation with no complete total (19)
403 forbidden                the user lacks the feature the action needs (section 12, permissions)
409 pool_exhausted           phase 3: no free member for a requirement; details name it (section 17)
422 strategy_failed          phase 3: a requirement names an unregistered strategy, or its strategy
                             threw or returned an invalid pick; details name the requirement (17, 20)
409 slot_taken               phase 4: the slot was taken a moment earlier (section 19)
```

The reservation form saves with **one command**, `bookings.bookings.save`: whatever changed among
target, participants, expected start, note, start date and length, in one transaction under one
set of locks, all or nothing. A refusal — an overlap under `reject`, a closed reservation — leaves
the reservation as it was and names the field it stopped at. One save is one undo entry and one
`bookings.booking.changed`; server-side it still emits `.updated`, `.placed`, `.moved` or
`.resized` for each kind of change it made, so subscribers see what happened. The single-purpose
action routes stay for the timeline and for other modules. A status change and a cancel go out on
their own, at once. An answer that places, moves or resizes flags a start on a free day (section 8).

Events of the writes: creating a reservation emits `bookings.booking.created` only, also when it is
created with a start date — the payload carries the window. Placing an unplaced one emits
`placed`, unplacing `unplaced`, a move `moved`, a resize `resized`, a cancel `cancelled`; every other
status change rides `updated` with the status in its payload (section 12, Events). There is no
delete route (7.1): `deleted` is emitted only by the undo of a create; undo of any other write emits `updated` with the
restored state.

The timeline read is one request on purpose: the screen needs rows, bars, windows, calendar state
and the unplaced list at once, and separate queries would give flicker and different moments in
time. The category filter gives
the view of free subjects from section 2: the same rows, and you can see which ones have no bar in
a given window.

Every conflict the module returns — in the timeline read, the conflict read and the write
response — says what kind it is and what it collides with. For an overlap: the other
reservation and its target. For unavailability: the window with its dates. Its reason is not
returned in phase 1, to anyone — the review of 17 December 2026 settled that (section 5,
decision 1c of section 21) — and its dates only to a user with window access (section 5; P9 of section 21),
who alone gets windows and the "hide unavailable" filter; for anyone else the filter is ignored. A
bar can carry both at once, so it is a list. In advisory mode a person
decides, and without the other side there is nothing to decide on. The two extra filters serve
the same person: "only conflicts" for the morning check, "hide unavailable" when looking for a
free subject.

### Occupancy service

The only server-side entry for other modules. Question: a list of subjects and a date range.
Answer: for each subject a list of busy intervals, each with the identifier of the reservation and
the target. It counts only open reservations. It does not add unavailability — that is different
information, asked from the provider plugins (section 6). It answers in bulk, without paging, and
the date range is capped at 366 days — a longer question is rejected, so the answer has a bound.

The question may carry the caller's entity manager; a caller inside a transaction that holds this
module's locks — an occupancy source during a write (section 20) — passes its own, so the read does
not wait for a second connection.

The occupancy service says what is booked. The availability service (section 20) says what else
makes a subject busy. Both are in the container; a module that only needs "what is booked" uses the
first.

### Undo

Commands are undone by the platform's command mechanism: each one saves the state before the
change and can restore it. That mechanism is the audit log's undo, and it sets two preconditions
the screens rely on:

- **the user needs `audit_logs.undo_self`.** The default employee and administrator roles have it;
  a custom dispatcher role must be given it next to `bookings.manage_bookings`, or the "Undo" in
  the confirming message is not offered (section 12, permissions),
- **only the author's latest undoable entry can be undone** — the latest of that author for the
  same record, or their latest overall when the entry names no record. There is no timer. A
  cancelled reservation takes no other write, so a cancel stays its author's latest entry on that
  record and stays undoable (7.1). The module adds one limit: on a closed reservation only the
  closing status change can be undone; any older entry is refused with 422 `booking_closed`. A
  user with `audit_logs.undo_tenant` next to `audit_logs.undo_self` — the default administrator role
  has both — can also undo another user's entry, when it is that user's latest on the record. The
  compound Save of the edit mode (section 11) touches many reservations and names none; it can be
  undone only until the same user writes anything else.

Undo is a write like any other — in reject mode it goes through the
same overlap check, so it will not restore a conflict that a normal write would not let through.
It also asks the occupancy sources with the restored windows, and a `blocking` interval refuses it
in every mode (section 20). The undo of a compound Save is one entry, so it is refused whole when
any restored change is refused.
For the same reason undo is refused with 400 `subject_inactive` when one of the reservation's
subjects was taken out of use in the meantime: an undo must not bring back what a new write could
not create.

Undoing the addition of a subject is refused with 409 `subject_in_use` once any reservation names
it; until then it removes our row and keeps the registry's record (section 6).

### Write and conflict

In advisory mode a write that creates a conflict **is not an error**. It succeeds, and the list of
conflicts, in the shape above, comes back in the response.

In reject mode the write fails and returns an error carrying the same list — which subject,
which slot, with what — so the screen can show it instead of saying "could not save".

In confirm mode (phase 2) a write with warnings fails with 409 `confirmation_required`, the same
list and each item marked `confirmable`; the screen asks for the reason and sends the write again
with the confirmed list (section 9). Reject keeps its phase 1 behaviour in every phase: an
overlap and an unavailability window fail, with 409 `booking_conflict`. In every mode a `blocking` interval of a product source
fails the same way, its conflict marked with severity `blocking` and its source (section 20).

### Things that are easy to forget

Every route exports a description for the API documentation — those from the factory and those
written by hand. Without it, the route is not in the documentation.

The last change date does not appear in list responses by itself — it has to be listed explicitly
among the returned fields.

Every editable entity's list, detail and mutation response exposes `updatedAt`; timeline bars
carry the booking's version too. `CrudForm` derives the expected-version header from
`initialValues.updatedAt`, including deletes. Other UI mutations use `useGuardedMutation` and
`withScopedApiRequestHeaders(buildOptimisticLockHeader(record.updatedAt), ...)`, with
`surfaceRecordConflict(err, t)` for the canonical conflict bar.

The header is `x-om-ext-optimistic-lock-expected-updated-at`. Custom command/action handlers use
`enforceCommandOptimisticLockWithGuards(container, input)` from
`@open-mercato/shared/lib/crud/optimistic-lock-command`, checking the current scoped record under
the write transaction before applying changes. A typed action `updatedAt` is explicitly mapped
to the helper's `expected`; it is not a second concurrency mechanism. Single-record routes
forward the header through `ctx.request`. Compound Save maps each change's own `updatedAt` to
its expected token, so a parent or ambient header cannot overwrite a child's version. A settings
save protects the settings row's version while replacing its lists in the same transaction.
The platform's `OM_OPTIMISTIC_LOCK` mode and legacy missing-token behavior remain unchanged;
the new UI always sends a token for edits and deletes. The canonical 409 body is
`{ error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt, expectedUpdatedAt }`.
The coverage test in core rejects new direct uses of the older synchronous helper unless they
are on the allow-list; every new command uses the guarded variant.

### Events

Names are a contract and do not change after release. Pattern: module, entity, action in the past
tense.

```
bookings.booking.created / .updated / .deleted                  not marked for the browser
bookings.booking.placed / .unplaced / .moved / .resized / .cancelled   not marked for the browser
bookings.booking.creating / .updating                           synchronous "before" events, may veto (20)
bookings.booking.changed                                         the only event marked for the browser
bookings.conflict.detected                                       not marked for the browser
bookings.coverage_gap.detected                                   not marked for the browser
bookings.target.created / .updated / .deleted                   factory route events
bookings.subject.created / .updated / .deleted                  `.created` by `bookings.subjects.add`, `.updated` by `bookings.subjects.update`, `.deleted` only on the undo of an add
bookings.subject_category.created / .updated / .deleted         factory route events
bookings.settings.updated                                        after each saved section
```

"Not marked for the browser" means only that: every event still reaches server-side subscribers,
other processes and, when persistent, the queue; the browser mark adds delivery to the browser on
top. The reservation events are emitted persistent, so a persistent subscriber in another module —
an external calendar (section 20) — gets the queue's retries.

`bookings.booking.changed` carries a list of reservation ids, the subject ids, the affected window,
the status when a single reservation changed, and the kind of change — a write, a Save of the edit mode, a coverage day turning over, a planner
rule changing. It is emitted after every reservation write, once per compound Save, by the scan for
each zone whose day turned over, and by the planner subscriber for the subject concerned. A screen
refetches the range it shows. When a large Save would exceed the stream's 4 KB limit, the platform
cuts the payload to `{ truncated, id }`; the screen treats a truncated `changed` as "refetch what I
show", so nothing is lost. Server-side, the compound Save still emits `.moved` and `.resized` per
applied change.

Later phases add:

```
bookings.service.created / .updated / .deleted                   phase 3
bookings.page.created / .updated / .deleted                      phase 4
bookings.booking.requested / .confirmed / .declined / .expired   phase 4
bookings.booking.paid                                            phase 4
```

Open screens refresh by themselves, without a reload, through **one browser event of its own:
`bookings.booking.changed`.** The platform marks an event for the browser on its definition, and
the browser then receives exactly the payload the event was emitted with — there is no separate,
reduced browser payload. The browser stream filters by tenant and organization, and by recipient
users or roles when the event names them; it does not filter by feature, and the platform has no
resolver of feature holders the event could name. So every signed-in user of the organization
receives a module event, also one without `bookings.view`, and a
target's name can be a patient's (7.4). So none of the reservation events above is sent to the
browser; they keep their full payload for server-side subscribers. Reservation and target events
carry the target's id, never its name; a subscriber that needs the name reads it through the
module's routes, so an event job kept by the queue holds no personal data. After every reservation write
the module emits `bookings.booking.changed` as well, marked for the browser, carrying only the
fields listed above — identifiers, window, status, kind of change — and no names. An
open screen refetches through the module's routes, which check the user's features. The small
payload also keeps under the stream's 4 KB limit, above which the platform cuts any payload down to
an id — a reservation with ten participants and their conflicts would not fit. Completing a reservation, marking a no-show and bringing it back to open ride
`bookings.booking.updated` with the status change in the payload; only cancel has its own name,
because it is the status change other modules react to.

The module declares its own notification types, and the platform's infrastructure delivers them.
The types are `bookings.conflict` and `bookings.coverage_gap`. Background jobs go through the
`bookings-scan` queue, and from phase 4 the request jobs through `bookings-requests` (section 19).
Notifications are merged by a grouping key: conflicts by subject,
gaps by target — so the dispatcher does not get ten notifications about the same excavator.

Conflict and coverage notifications go to the holders of `bookings.manage_bookings` in the
organization; nobody outside it sees them. The platform's "notify the holders of a feature" call,
`createForFeature`, already does what the module needs, so `notifications` does not change: it
restricts recipients to the organization whenever the call carries one, and it authorizes the
candidates in batches of 200, so an organization with more holders than that still reaches all of
them (#12212). The module still passes `restrictRecipientsToOrganization: true` explicitly, so a
later change of the default cannot widen the audience. A conflict of kind `unavailability` goes in
a call of its own, with `additionalRequiredFeatures` set to `planner.view` and the subject's
registry feature (the call supports it when restricted to the organization), so only holders of
window access are notified of it, with its dates; the others see the conflict on the bar, without
dates (above).

One property of that call decides how the module uses it. Without an organization in its context
the restricted call sends nothing: it logs a warning and returns an empty list, and the same
happens when the container is missing or the permission check throws. The scan runs under a
system-scope scheduler entry with no tenant and no organization of its own (section 5), and the
planner subscriber runs outside any request, so no sender relies on an ambient scope. The write
path, the planner subscriber and the scan each pass the tenant and the organization of the
reservation or target they just processed as the context of `createForFeature`. An empty result is
not treated as "nobody to tell": it is logged with the organization id, reported through the
platform's error reporting and counted in the scan's result. It is not sent again — the reported
pair is already recorded, which is what keeps a dismissed notification dismissed (section 9) — and
the conflict stays visible on the timeline and in the conflict read. Phase 4 adds the types `bookings.request` — a new
request from a page — and `bookings.request_expiring`, with the same recipients; the customer is
told by e-mail, not by a notification. Their text carries the service, the date and a link to the
request, never the customer's name or contact: a stored notification would outlive the clearing
of the request (section 19).

A notification is removed for every recipient when what it reported is gone. Each one is
created with the record it is about as its source: the subject for a conflict, the target for a
coverage gap. When the subject has no reported conflict pair left — a write removes the pairs of
the subjects it touched, the scan only those inside its horizon — or the target has no unplaced
reservation inside the threshold, the module deletes the notifications with that source through
the platform's notification service (section 9). That delete is scoped by tenant
and source, not by organization; it is still safe, because a source is a subject's or a target's
own identifier and belongs to one organization. No "resolved" event is needed for this; the table
of reported conflicts (section 9) already knows what was reported. Dismissal still holds: the scan reports a conflict
only once, when it is new, so nothing recreates a dismissed notification the next morning.

### Permissions

Three: view, manage bookings, manage settings. Their identifiers are `bookings.view`,
`bookings.manage_bookings` and `bookings.manage_settings`. The occupancy service for other
modules is called `bookingsOccupancyService`.

Later phases add three: `bookings.override_conflict` to confirm warnings (phase 2),
`bookings.manage_services` (phase 3) and `bookings.manage_pages` (phase 4). Confirming a request
from a page needs `bookings.manage_bookings`, like any other change of a reservation.

Which action needs which feature:

| Action | Feature |
|---|---|
| see the timeline, reservations, targets, subjects, categories, conflicts | `bookings.view` |
| create, edit, place, unplace, move, resize, change status of a reservation; save the edit mode | `bookings.manage_bookings` |
| create, edit, delete a target | `bookings.manage_bookings` |
| list a provider's candidates | `bookings.manage_bookings` plus the registry's own view feature — `resources.view`, `staff.view` (section 6) |
| add a subject | `bookings.manage_bookings`; for a new record also the registry's own create feature (section 6) |
| read and save settings, the conflict policy and its exceptions | `bookings.manage_settings` |
| create, edit, delete subject categories | `bookings.manage_settings` |
| write an unavailability window | `planner`'s right to manage availability (below) |
| confirm warnings under `confirm` (phase 2) | `bookings.override_conflict` |
| create and edit services (phase 3) | `bookings.manage_services` |
| create and edit booking pages (phase 4) | `bookings.manage_pages` |
| confirm or decline a request from a page (phase 4) | `bookings.manage_bookings` |
| undo one's own write from the confirming message | `audit_logs.undo_self` — in the default roles; a custom role needs it (section 12, Undo) |
| edit a subject, take it out of use or back | `bookings.manage_bookings` |
| link a request to a person, or create one (phase 4) | `bookings.manage_bookings` plus `customers`' own people permission |

After the module is enabled, the administrator gets all of them, and a regular employee gets view —
the module works at once, without granting permissions by hand; in an existing installation after
a one-time sync of role permissions (section 14).

One permission from outside the module is added to this: writing unavailability windows requires
the right to manage availability in the schedules. It belongs to `planner`, not to us, and its
check works only with the service from the HR module (section 5).

## 13. Tests as the definition of done

Integration tests come in the same change as the code. Each one sets up its own data, preferably
through the API, and cleans up after itself. None relies on demo data.

This table is also the definition of done: until a row has coverage, the module is not finished.

| Area | What must be covered |
|---|---|
| sensitive storage and search | with platform encryption enabled, raw stored target and subject names and booking notes are encrypted; authorized scoped reads return clear values, wrong-scope reads return none; both name pickers use hashed-token prefix matching; scrambled encrypted subject inserts still sort by category/name with stable multi-page order before paging, and an encrypted-sort row cap surfaces its warning; capturing plaintext fulltext and embedding boundaries finds no names, notes or override reasons from generic fields or explicit source/presenter/link text; phase 2 also verifies the encrypted override reason and identifier-only confirmed-warning snapshot, with display text resolved through authorized reads |
| optimistic-lock contract | list/detail/action results and timeline bars return `updatedAt`; a fresh edit followed by stale update, delete or timeline action returns the canonical 409 `optimistic_lock_conflict` body and shared conflict bar; a compound Save uses each booking's expected token, so a stale child is refused without substituting a parent token; settings-list replacement checks the settings row's version; guarded command enforcement runs inside the write transaction and respects the platform mode |
| targets and subjects | write and read within organization bounds; rejection on a stale record version; removing a subject by undo and re-adding it returns to the same row, back in use with a fresh name; there is no route to delete a subject; a subject taken out of use keeps its bars and is refused in any new write with `subject_inactive`; a target with open reservations cannot be deleted and the refusal gives their count |
| reservations | there is no delete route; cancel is the way out; place on a placed one gives `booking_placed`, move on an unplaced one `booking_not_placed`; resize of an unplaced one changes only its duration; unplace clears the dates, keeps duration and expected start, frees the slot and emits `unplaced`; unplace of a closed one gives `booking_closed`; changing the target of a placed one keeps its local start date and recomputes the window in the new target's zone; a duration above 365 working days, a note above 2000 characters and a name above 200 are rejected; a new target with an existing name is accepted with a warning |
| subject categories | name unique per organization regardless of case; a category used by a subject cannot be deleted and the refusal gives the count; a policy exception points at a category |
| providers | every built-in plugin is reached only through the provider registry and the public provider type: a third plugin registered by a test module is listed, attached, shown with its own card link and asked for unavailability exactly like the built-in ones; each built-in plugin builds its card link itself; a provider switched off in the organization's settings is not offered when adding, its subjects are read-only and marked "unavailability unknown", and another organization is unaffected; creating a subject through both built-in plugins; adding a subject offers the kinds person and thing only, and no plugin for `staff` teams is registered; without the registry's own create permission the plugin is refused before its command runs; attaching a record that already exists in the registry; undoing an add removes only our row and keeps the registry record; a subject from a disabled provider module does not disappear from history and takes no new reservations |
| expansion function in planner | a pure function, tested in `planner/lib/__tests__` with literal rules and no database: windows from the subject's own unavailability rules; windows from the schedule's rules when the subject has none of its own; a subject with only own unavailability rules (a leave, a rule from our form) keeps its schedule's windows too; an own availability rule switches the schedule off; one-off rules (leave) give windows that keep their stored start and duration, not snapped to a calendar day; a three-day one-off rule gives one three-day window; every window carries its rule's zone as stored and its `source`, and no reason; a rule anchored the pre-#8110 way is returned as stored; declared-zone recurrences reuse `respectTimezone: true` across both DST transitions and weekly templates; a rule of a subject not asked about is ignored; a subject type other than `member` and `resource` is expanded like any other; empty result for a subject with no rules; a rule with an empty or unresolvable zone is expanded in UTC and returned with its stored zone; a `FREQ=WEEKLY;COUNT=1` rule is expanded by the repeating path and gives its single occurrence, as planner does; an unparseable rule gives no window and no error |
| expansion function, existing callers | `getMergedAvailabilityWindows` returns the same windows as before for the same input, with and without `respectTimezone`; `PlannerAvailabilityService` and its registrar are unchanged; in pull request 1b, `GET /api/staff/availability/windows` answers as before for a member with a schedule, a leave, a pending leave and a repeating manual rule, and the existing tests of `staff` pass unchanged |
| `staff` on the shared function (pull request 1b) | route tests written before the change and passing unchanged after it: a one-off unavailability rule of two hours gives a two-hour window; a three-day one-off rule gives three days; a rule from 23:00 to 01:00 covers both days; "outside working hours" next to such a rule, for a member with hours of their own, covers the rest of that day; a mirror rule that no longer matches its leave request is expanded as stored; an excluded date of a one-off rule removes it; the mirror rules of an approved leave are still dropped before the expansion and the leave window is unchanged (section 5); a rule with an unresolvable zone answers as today, in UTC, not with an error; a date-only excluded date of a one-off rule in `Europe/Warsaw` removes the occurrence of that Warsaw day, also on a UTC server; a `FREQ=WEEKLY;COUNT=1` rule is expanded by the repeating path and gives its single occurrence, as today; an unparseable rule gives no window and no error, as today |
| place / move / resize | end computed from duration and the working calendar, including 2.5 days = three days; three days from a Saturday cover Saturday, Monday and Tuesday and the answer flags the free start; every write but a status change on a closed reservation gives 422 `booking_closed`; rejection on a stale version; placing clears the warning counter |
| status change | every pair from the transition matrix: allowed ones pass, disallowed ones are rejected; closed ones free the slot; bringing a completed reservation back to open recomputes conflicts and can fail in reject mode |
| participants | a reservation created through the API with two participants; conflict counted separately for each; the same subject twice in one reservation is rejected; no participant at all is rejected; cancelling frees both; removing one participant leaves the other busy |
| interval bounds | touching reservations do not conflict; overlapping by one day conflicts; "to" before "from" rejected by the database |
| conflicts, advisory mode | the write passes, conflicts come back in the response with their kind and the other side: the other reservation and its target |
| conflicts, reject mode | a second write for the same slot fails, and the error names the subject and the slot; two parallel writes — only one succeeds; a write into an unavailability window fails too (row "conflict with unavailability") |
| conflict policy | default mode from settings; a per-category exception wins; a reservation with participants from different categories gets the stricter mode; changing the setting changes the write behaviour |
| conflict with unavailability | under `advisory` it warns and the write passes; under `reject` a write that adds time onto a window fails with 409 `booking_conflict` of kind `unavailability`, a category exception set to `reject` refuses it whenever a participant of that category is in the reservation, by the stricter-mode rule of section 9 — a reservation of a doctor under `reject` and an ultrasound under `advisory` is refused by a window on the ultrasound, while the ultrasound booked alone only warns, and a cancel, an unplace, a close or a shortening resize under a window passes; a window written in planner onto an existing reservation is reported, not refused, in every mode; with `planner` unreadable, with the provider's module disabled or with the provider switched off, a write that adds time for that subject fails under `reject` with 503 `unavailability_unknown`, naming the subject and no dates, also for a user without window access; a write under `reject` with one participant on a known window and another whose windows cannot be read fails with 503 `unavailability_unknown`, not 409 `booking_conflict`; while a cancel, an unplace, a close or a shortening resize passes; under `advisory` it passes and its answer carries a conflict of kind `unavailability` marked `unknown` for that subject; with the `unavailability` source switched off no write is refused or warned for a window, in any mode; the settings screen states the effect next to both switches; a user with window access gets the conflict with the window's dates in the write's answer, in the 409 and in the conflict read; a user without `planner.view`, or without the registry's view feature, gets it in all three with kind and subject only — no `window`, no `other` — and is still refused under `reject`; a `bookings.conflict` notification of kind `unavailability` reaches only holders of `bookings.manage_bookings` who also have window access; no response of the module carries a window's reason or note, for any user, also one who holds `planner.view` and also for an HR leave; the loader asks planner for no reason column; a window written directly in planner is visible in the conflict read and detected by the scan |
| day of a planner window | a Monday leave stored at UTC midnight lands on Monday in a UTC+2 zone; an all-day inspection stored at Warsaw midnight lands on its own day, not the day before; a 23:00–01:00 window blocks both days; a reservation from Tuesday does not conflict with the Monday leave; a two-day window Mon 00:00Z–Wed 00:00Z blocks Monday and Tuesday in a UTC+2 zone, not Wednesday; a one-day window from the planner date editor on a UTC server lands on its own day; windows anchored to midnights of the subject's zone, of UTC and of the organization's zone are each recognised; a whole-day window anchored to none of them falls back to the middle rule per day; a date-specific rule written under #5868 in `Europe/Warsaw` lands on its own day for a Warsaw subject through its declared zone, also when the server runs on UTC; a whole-day window anchored to the midnight of a server in none of the known zones, for a subject twelve hours or more ahead of that server's zone or more than twelve hours behind it, lands on the neighbouring day and under `reject` refuses a write there — the documented limit of section 8 |
| time zone change | a target's zone change is refused with 409 `target_zone_locked` while it has open placed reservations in working days, with their count, and allowed when there are none or only reservations in minutes; the organization's zone change leaves existing targets and subjects unchanged |
| occupancy service | bulk answer shape per subject; open reservations only; unavailability not included; another organization's reservations not returned; a range above 366 days rejected |
| undo | undo into a slot that now conflicts fails under `reject` and succeeds under `advisory` with the conflict returned; undo from the message on the board restores the previous dates; undo of a create removes the reservation; undo of a cancel restores the open reservation under the same checks; a cancel stays undoable by its author after their writes on other reservations; another user can undo it only with `audit_logs.undo_tenant`; an older entry on a cancelled reservation, including its create, cannot be undone (`booking_closed`); only the user's latest entry on a record can be undone — an earlier move of a reservation moved again is refused; a role without `audit_logs.undo_self` gets no "Undo" in the confirming message; undo with a subject taken out of use since gives `subject_inactive`; undoing the addition of a subject that reservations name gives `subject_in_use` |
| locks on every occupancy write | two parallel writes into one slot under `reject` — only one succeeds — for each write on the list of section 9: create with a date, place, move, resize, a participant change, a target change, a form save, a compound Save, a reopening status change, undo; a target change racing a delete of the new target — the delete waits or the change is refused, never a reservation under a deleted target |
| compound Save | part refused under `reject`: the rest applied, refused changes answered with their codes; one undo entry that restores only what was applied; one `changed` event, and a truncated one makes the screen refetch |
| form save | one command; a refused overlap leaves the reservation unchanged, with no half-applied field; one undo entry |
| subjects | an orphaned registry record is offered for attachment, and the form does not resubmit; `PUT /subjects` takes a subject out of use and back |
| limits | a timeline range above 366 days, a conflict read above 366 days or 100 subjects, and a page above 100 are rejected |
| planner subscriber | an HR leave event refreshes open timelines through `changed` and reports a new conflict once |
| search | provisional targets are not found; the target name is found by a three-letter prefix, not by an inner part |
| categories | a category used only by a policy exception cannot be deleted |
| timeline read | response shape: rows, bars, windows, calendar state; windows and their dates only for a user with window access (`planner.view` and the registry's view feature), none and "hide unavailable" ignored without it; a bar's unavailability conflict carries no dates without it; every window labelled by the screen "Unavailable"; paging by rows; category filter; "only conflicts" leaves only rows with a conflict; "hide unavailable" drops subjects with an unavailability window inside the requested range; a reservation with two participants gives a bar in each of their rows; conflict computed on read; completed and no-show bars returned, cancelled ones not; a subject not in use returned only with a bar in the range; rows sorted by category, then name, uncategorised last; overlaps labelled "several targets" before "same target"; only subjects of the own organization |
| "unplaced" list | reservations without dates, paged, own organization only |
| settings | a read with no row returns the defaults and creates nothing; the first save creates the row; write and read; rejection of an invalid time zone; a threshold outside 0–250 rejected; no weekday left as a working day rejected; a first save without a zone gives 400 `time_zone_required`; before the zone is chosen, creating a target or a subject, every reservation write and the timeline read answer 409 `settings_required` while lists still work, and the scan skips the organization; more than 1000 holidays or 200 exceptions rejected; an exception for an unknown category gives 400 `unknown_category`; holidays: one per date, a second entry for the same date refused; a policy exception per category, a missing one meaning the default; another organization's settings are not visible; a source severity for an unknown or built-in source gives 400 `unknown_source`, more than 100 are rejected; the screen lists every source of the service in use, built-in ones included, with an "in use" switch and, for product sources only, a severity; a provider key that is not registered gives 400 `unknown_provider`, more than 100 provider rows are rejected, and a provider switched off is not offered when a subject is added while another organization still gets it |
| occupancy sources | a registered source's intervals show on the timeline and in the conflict read; a `warning` source warns, and under `reject` still only warns; a `blocking` source refuses the write in every mode with its kind named; the organization's severity setting overrides the source's default; a source the organization switched off is not asked for it on the timeline, in a write, in the conflict read or in the scan, while another organization still gets it; a built-in source can be switched off and a severity for it is refused with `unknown_source`; `createBookingsAvailabilityService({ sources, disabledSourceIds })` drops the named ids for every organization; an `unknown` answer lets a staff write pass with a warning, also from a `blocking` source; a source that throws answers `unknown` and is logged; the built-in `unknown` of a subject whose windows cannot be read refuses under `reject` with 503 `unavailability_unknown` and warns under `advisory`; the source's intervals are not returned by the occupancy service and create no notifications; an interval carrying the booking id of a reservation of this module, also a cancelled one, is ignored; intervals are clipped to the range, and one ending before it starts or for a subject not asked about is dropped; a cancel, an unplace and a resize that shortens a reservation pass under a `blocking` interval that landed on it later, and a move refused by it names only the added time; a participant swap in an unchanged window is refused when the joining subject is blocked; a target change that shifts the window onto a `blocking` interval is refused; when the whole service throws, its product sources count as `unknown` and the overlap still refuses under `reject`; a `blocking` interval refuses under `advisory` too, with 409 `booking_conflict` and severity `blocking`; a compound Save with a refused middle change keeps the others, and the change after it is checked without it; an undo onto a `blocking` interval is refused, and the undo of a compound Save is refused whole; reopening a completed or no-show reservation, and undoing a cancel, onto a `blocking` interval are refused |
| availability override | a `blocking` product source that marks one doctor busy on Monday: registered by a module, it refuses a write on that Monday and shows in the conflict read and on the timeline; built into the set through `overrides.di` in `modules.ts`, it does the same (free slots and the automatic pick: phase 3 rows); a set built without `unavailability` lets a write into a leave pass with no warning, and the timeline and the scan no longer show or report that leave; a service built from an empty list still detects and, under `reject`, refuses an overlap; `null` on the key makes a write and the conflict read fail with the internal error; with an override in both a module's `di.ts` and `modules.ts`, the one in `modules.ts` wins; registering a built-in id is ignored with one logged error and does not throw, so the module's other registrations stay; registering the same id twice keeps the first, silently |
| time zones | a reservation's days resolved in its target's zone, a window's in its subject's, never the browser's; a Monday leave in Lisbon does not conflict with a Tuesday visit in Warsaw; a Monday HR leave lands on Monday for a subject in Auckland; two visits on one date in Kiritimati and Honolulu are both found by the widened query; coverage "today" is the target's; both clock-change cases; the date library is imported only in its adapter |
| coverage gap, read | working days counted from the calendar (free days, holidays); today counts when it is a working day; the expected start day gives 0 days, not overdue; the day after gives "overdue"; a reservation placed after its expected start shows "starts N working days late"; the same result on the server and in the browser |
| reconciliation scan | signal when the day count entered the threshold; a second run the same day emits no second one; an overdue reservation signals once; each target zone of an organization is processed once per its own local date and a late tick does not skip a day; a target eight hours ahead of the organization gets its new day within an hour of its own midnight; a conflict from a window with no event is detected; a conflict reported yesterday and unchanged is not reported again; a leave approved at 10:00 and a reservation placed into it at 11:00 — reported by the write, dismissed — is not reported again by the scan; a window written beyond the horizon is reported on the day it enters it; a conflict reported by a write beyond the horizon and dismissed is neither removed by the scan nor reported again when it enters the horizon; an HR leave that clashes is reported by the subscriber within seconds and not again by the scan; a planner editor rule, which emits no event, is reported by the next scan; a window beyond the horizon is not scanned; a settings save is not refused because the scan ran in between |
| events | each of the server-side events emitted by the right write; every reservation write also emits `bookings.booking.changed`, the only one marked for the browser |
| notifications | two conflicts of the same excavator merged into one notification; gaps merged by target; a dismissed conflict notification does not return after the next scan; a conflict notification disappears for every recipient once the clashing reservation is moved away, by a write and by the scan; a coverage gap notification disappears after placing, but stays while the target has another unplaced reservation inside the threshold; recipients limited to the organization's holders of the manage permission |
| permissions | a view role does not write; manage reservations without the planner right does not write a window; the administrator does |
| board screen | rows and bars draw, conflicts are marked with their kind and the other side, the view refreshes after an event; a reservation with two participants draws in both rows and moves as one; in edit mode moves and resizes stay a draft, changed bars are marked, "Save" writes all changes as one compound command and keeps refused ones marked, "Discard" drops the draft, leaving with unsaved changes asks first; a viewer has no edit mode; the timeline library loads only on this screen |
| forms | creating a reservation, saving a target, saving settings section by section; the unavailability form takes whole days, writes one rule at the subject zone's midnights, offers planner's reasons for the subject's type and only subjects in use, sends the request to the planner endpoint and, after success, calls the conflict read, which returns unavailability conflicts too (a contract test, not a pass through our server) |
| idempotency | the same create sent twice with one key gives one reservation and the same response; the same key with another payload gives 409 `idempotency_key_reused`; the same key from another user or another organization is independent; a key older than twenty-four hours is ignored on lookup, so a repeat writes a new reservation; the next insert of the organization deletes its expired keys; the worker of the `bookings:retention-prune` schedule deletes the expired keys of an organization that has not written since, and matches only jobs for this module; without the scheduler the schedule is not registered, nothing throws, those keys stay and a lookup still ignores them |
| API contracts | every route answers the shapes and error codes of section 12; 409 `booking_conflict` carries the conflict list; 422 for a transition outside the matrix; `pageSize` above 100 rejected |
| customer link | a person target cannot be saved without a link to a person in `customers` (400 `customer_required`), takes its name from that person and follows a rename; a target of kind `other` saves without a link; with `customers` disabled no person target can be created and existing ones stay bookable; a reservation for a person target whose link an erasure cleared is refused; after `customers.person.deleted` the target keeps its last name, shows the person as deleted and a new reservation for it is refused with `customer_required`, while its reservations stay; the subscriber matches on `entityId`, not `id`; undoing the delete (`customers.person.created`) makes the target bookable again; a target linked to a person shows the person's name; a reservation tab on the customer card lists its reservations; with `customers` disabled the link stays stored and is not shown |
| extension points | every declared host appears in the extension-point catalog the build produces; for each injection spot and replaceable component a test on the real screen, not only on the registry; a mutation guard and a "before" lifecycle subscriber can each refuse a reservation write with their message, in every mode |
| security of reads and events | listing a provider's candidates without the registry's view feature is refused, for `staff` and for `resources`; a `staff` read of another organization returns nothing; the import-boundary test fails on any import from `staff`; no `bookings.booking.*` event other than `changed` is marked for the browser; `bookings.booking.changed` carries no target or subject name and stays under 4 KB with ten participants; a user without `bookings.view` who receives it and refetches gets 403 |
| notifications, many users | with more than 200 holders of the feature in the organization, every holder still gets the notification; holders in another organization of the tenant do not — a regression test of the platform behaviour the module relies on, not of a change |
| notifications, sender scope | the write path, the planner subscriber and the scan each call `createForFeature` with the tenant and organization of the processed reservation or target, never an ambient scope; a scan started from the system-scope scheduler entry still notifies the holders of each organization; a call that returns no recipient is logged with the organization id, reported and counted, and does not stop the other organizations |
| scan, one at a time | two workers on the same organization at the same moment — one processes it, the other skips; a run longer than the tick does not start a second one |
| optional modules | without `staff` the module builds and runs: the `staff` plugin is not registered and no query names a `staff` entity, no people offered, the unavailability form hidden, person rows marked "unavailability unknown"; without the scheduler no scan entry is registered and the settings screen says so |
| reading rules under the locks | inside a reservation write the planner rules are read through the engine of the question, which the write path builds on the transaction's entity manager, on the same connection as the locks — asserted against a real database with a pool of one connection, where a read on a second connection would hang; outside a transaction the question carries the container's engine; `lib/availability` imports no engine class; a rule committed just before the read is seen; rules arrive complete across more than one page of 100 |
| privacy and retention | `privacy.ts` validates, claims or exempts every table of the snapshot, and passes the platform's privacy coverage check with no baseline entry; export for a person in `customers` returns the targets linked to them with their reservations and notes, and for a team member the subject row and the windows of their reservations; erasure anonymizes — the target's name and customer link and the notes for a person, the copied name for a team member — keeps dates, statuses and participant rows, and takes the member's subject out of use; the notes of a completed reservation are emptied too, no reservation event is emitted, and the erased name reads "Removed person"; after it the old name is found neither in the tables nor through search; without Enterprise the handler is registered and never called; `registerModuleRetentionSchedules` registers `bookings:retention-prune` once, and returns without throwing when the scheduler is absent |
| data exit | `__tests__/data-exit.test.ts`: the declaration validates; every entity and every table of the snapshot is either in `gdprReturn.entities` or in `exclude`; every allowed field is a real column, is not `tenant_id` and matches no secret pattern; a projected row carries the allowed fields only; the idempotency keys, the scan state and the reported conflicts are excluded with a reason |
| name refresh | renaming a resource, a team member or a team in its registry renames every subject that points at it |

Phases 2–4 bring their rows with their code:

| Area | What must be covered |
|---|---|
| minutes (2) | end = start + minutes, across a free day too; two visits on one day conflict only when hours overlap; a visit conflicts with a working-day reservation on the same day; an all-day leave blocks the whole day of a visit |
| working hours (2) | a reservation outside the hours warns with `outside_working_hours` and never blocks; a subject with no availability rules is not checked; a working-day reservation warns only on a day with no hours |
| buffers (2) | the category's buffer extends occupancy for conflicts and is not a reservation; from phase 3, a service buffer wins over the category's (tested with services) |
| confirm mode (2) | a write with warnings fails with 409 `confirmation_required` and the list; a confirmation with the same list and a reason passes and stores both; a confirmation with a stale list fails with the new one; without `bookings.override_conflict` it is rejected; an overlap under reject is never confirmed; under reject an unavailability conflict still only warns, as in phase 1; a `warning` product source and an `unknown` answer are on the list to confirm, a `blocking` one never is; a resize that shortens a reservation a mirrored meeting landed on passes with no confirmation; a mirror interval shifted by a minute does not ask again, a second interval from the same source in the window does |
| calendar view (2) | reservations put into days in the view's zone — the subject's for a subject, the target's for a target — not the viewer's: a 23:30 Warsaw visit stays on its day for a London viewer; a doctor's 09:00 London and 09:00 Warsaw visits sit an hour apart in the doctor's view, each labelled with its zone; the ui calendar without a zone behaves as before; moving in the view goes through the move command; dragging an existing entry works only when the caller passes a drag handler, and the `planner` schedule, which passes none, behaves as before; in a Warsaw view a visit dropped on 10:00 by a London viewer becomes 10:00 Warsaw, also on the day the clocks change; the toolbar injection spot and the replaced reservation card render in the calendar view |
| services (3) | a product without a definition is not bookable; a reservation of a service gets participants from every requirement, its duration and its price copy; per-unit price times duration; changing the definition does not touch made reservations, also when a line is added or removed afterwards, because lines carry their own requirement copy |
| services from code (3) | a seed creates each defined service with its requirements in a new organization, through the service commands, with its key and checksum; a second seed creates nothing; a changed definition updates an untouched service; a service an administrator edited is left and the skip is logged; a deleted one is not recreated; a definition removed from code leaves its service; a product found by SKU and by handle; a role or resource type found by name ignoring case through its provider plugin, and by id from a definition built from the seed's context; a missing or ambiguous reference — the same role name in two teams — skips that service only, with a warning; a SKU and a handle that find different products skip it; a product an administrator already made bookable on screen is left and the skip logged; a renamed definition key whose product already has a seeded service is skipped, not duplicated; a seeded service an administrator took out of use stays out of use after a seed with a changed definition; a SKU moved to another product skips the service; two seeds at once leave one service and the rest of the hook runs; an administrator's save between the seed's read and write makes the seed's update fail and counts as a change; the checksum of a freshly seeded row computed from the row equals the stored one; a subscriber on `directory.organization.created` seeds a new organization of an existing tenant; another organization is not touched; `overrides.setup.seedDefaults: false` on the product module's entry seeds nothing; `mercato seed:defaults` seeds an existing organization |
| service lines (3) | a reservation with no line behaves as in phase 1; two lines give a window of their summed durations and a total of their summed prices; a check-up and a cleaning that both need a dentist get one dentist, two dentists when one line asks for two, two when one asks for a performer and the other for an assistant from the same staff role; allowed subjects intersect, and an empty intersection gives 422 `requirements_conflict`; differing strategies take the earlier line's; two fixed-list requirements with different lists stay two participants; removing the last line clears the merge keys and a new first line matches the participants again; a line added to an awaiting request from a page keeps it awaiting and restarts its waiting time; a line in another unit, day definition or currency is refused with its code; removing a line shortens the window, keeps the manual adjustment, refuses a result below one unit, and drops the participants only that line needed; removing the last line keeps window and participants; a resize of a one-line hotel stay to four nights charges four, and with two lines it changes the adjustment and marks the card; a line with no price marks the total incomplete; net and gross totals are summed separately; adding a line to a paid reservation gives 409 `booking_paid`, and so do a line-duration change and an undo restoring other lines, while a move or resize of a paid one changes only the adjustment and no line total; a line that narrows allowed subjects replaces an automatically picked participant outside them and refuses a hand-picked one with 422 `requirements_conflict`; the first line on a phase-1 reservation in working days with a hand-picked dentist keeps that dentist as its dentist, adds the line's duration to the existing one, and a line in minutes is refused; a count that drops removes the unticked participants, or the last added when none are named; adding a line onto a busy end is refused under `reject` like a resize; reordering changes neither window nor participants; one save is one undo entry that restores lines, window and participants; the buffer is the largest of the lines', once; the free slots read for two services in order lists only starts where the merged requirements are free for the summed duration |
| pools (3) | round robin over free members in a stable order; a busy member is skipped; a count of two gives two different members; no free member fails with the requirement named; two parallel writes for the last free member — only one gets it; a hand-picked busy member gives a normal conflict; a registered strategy named by a requirement is used instead of round robin; a strategy that returns a member outside the free list, or too few, fails the write; a requirement naming an unregistered strategy fails with the requirement named; a member a product source marks busy, `warning` or `blocking`, or `unknown`, is never picked |
| definition of a day (3) | three nights from 1 June are 1 June 15:00 to 4 June 11:00; a stay leaving at 11:00 and one arriving at 15:00 do not conflict |
| free slots (3) | only starts where every requirement has a free member; the grid and the ninety-day cap; computed on committed data; a start hidden by a product source, and the same start refused by a write when the source is `blocking`, also when the source comes from `overrides.di` in `modules.ts`; every start the read returns unmarked is accepted by a write under `reject` on unchanged data, with no product write check registered; a start only a member with an `unknown` source could fill is returned marked, and is absent from the public page |
| pages (4) | slots respect lead time, horizon and grid; a public free slots call longer than fourteen days is rejected; a request holds its slot; a slot taken a second earlier gives "just taken"; so does a slot that a `warning` interval or an `unknown` answer of a product source reached before the request, under every mode; `planner` unreadable gives no slots; rate limit and origin check; the same request twice gives one reservation; a reused key with other details is refused and returns nothing of the first request; the organization comes from the page, never from the request |
| confirmation (4) | confirm and decline; an unconfirmed request expires on time through its delayed job, and through the hourly safety net when the job is lost; "close to expiring" notifies staff; changing time or person of an unpaid request sets it back to awaiting and restarts the waiting time — the old expiry job does nothing; a paid reservation moved by staff stays confirmed and the customer gets an e-mail |
| customer (4) | an anonymous request links to no person and creates none, whatever e-mail is typed; its provisional target is absent from the target list and picker; at confirmation staff see the matching targets and attach or create a person, and a confirmation with the person left unlinked is refused; attaching moves the reservation and soft-deletes the provisional target; decline and expiry soft-delete it; in all three cases the soft-deleted target's name is replaced with the fixed marker in the same transaction; with the account option the target is linked to the logged-in person at once; contact fields are stored encrypted with the consent proof; after the page's retention the clearing job empties them — with the scheduler off too — and a test then reads the request, the soft-deleted target, the audit entries of the request, confirm and decline commands and of the expiry, and the staff notifications, and finds neither the name nor the e-mail nor the phone; a clearing job that runs after the retention was lengthened puts itself back |
| payment (4) | confirming with payment on creates a checkout link for the reservation's gross total; an incomplete total, or no line, refuses the confirm with 422 `price_incomplete`; a completed transaction marks it paid; a change after confirmation supersedes the sent link at once and sets it inactive after the commit, retrying while `checkout` refuses the edit during a payment; a transaction completing on a superseded link, or with another amount or currency than the current gross total, does not mark it paid; the new confirmation sends a link for the new gross total |

## 14. Translations, logs, deployment

### Translations

Every string the user sees sits in the module's translation files, in all languages required by
the translation sync check of the core repository. No labels are hard-coded in the code. The public
booking pages (phase 4) follow the same rule, and the page shows the language the customer's
browser asks for when it is one of them.

The timeline component translates nothing by itself. It gets ready strings from outside, so the
screen that embeds it does the translating — through the platform's translation mechanism, like
every other screen. Thanks to this, the component can be taken into another product without
changes.

### Logs

We log with the platform's tool, in fields, not in glued sentences. How much to log is set in the
environment.

What happens in the module is best seen through its events: what was placed, where a conflict
came up, where a coverage gap is coming. They can be listened to with a subscription, sent to the
browser or turned into a notification. The module adds no counters or charts of its own.

Every path that degrades — one that carries on instead of failing the request, or one that refuses
a write it cannot check — reports the failure to the platform's error reporting with a stable code,
so a degradation is still seen:

```
bookings.planner_unreadable      planner did not answer: unavailability shown as unknown; under reject the write is refused with 503 unavailability_unknown
bookings.provider_failed         a provider plugin failed; its rows are read-only
bookings.name_refresh_failed     a registry's update event could not refresh a subject's name
bookings.notification_failed     a notification could not be created or removed
bookings.scan_org_skipped        the scan skipped an organization after an error
bookings.expiry_job_failed       phase 4: an expiry job failed and waits for the safety net
bookings.clear_job_failed        phase 4: a clear job failed and waits for the safety net
```

### Where the module lives

It lives in the core repository as its own package, `packages/bookings` published as
`@open-mercato/bookings`, with the module in `packages/bookings/src/modules/bookings`, the way
`checkout`, `documents`, `webhooks` and `cart` are. This follows the merged core modularization
specification (`.ai/specs/2026-11-15-modularize-core-business-modules.md`): `packages/core` becomes
the platform kernel and every business domain lives in its own package, so a new business module
does not start inside it. The package is part of the core repository and is released with it; an
application installs the package and enables the module separately, because not
every application books anything. The timeline library does not reach applications that do not
use it: it is loaded lazily, only on the timeline screen (section 11). Reservations are a layer
above the resources registry, HR and the availability schedules, not a foundation they stand on.

The platform's guard tests reach the module in two ways:

```
scan every package by themselves        the command sweep of optimistic locking, the workspace UI
                                        sweep, the indexing check of factory routes
driven by a hand-kept map               the editable-entities guard and the record-locks audit
```

As its own package, the first three guard tests see it by themselves. The other two are driven by
hand-kept maps, and both already reach modules outside `packages/core`: the editable-entities guard
resolves a module's source directory in any `packages/*/src/modules/<id>`, and its map already
lists `availability` and `customer_groups`, which live in their own packages. So the module only
adds entries: `bookings: [...]` with its user-editable entities to the map of the editable-entities
guard, and one decision per listed entity — enabled with its resource kind, or exempt with a
reason — to `RECORD_LOCKS_DECISIONS` in the record-locks coverage test, which fails on an audited
entity without one. Both files are in `packages/core/src/__tests__`. Section 22 lists every file
outside the package that the module skeleton touches.

Beyond that, the module follows the repository's conventions for a new module:

- lazy loading of heavy libraries with an import-boundary test,
- mutation guards on hand-written routes,
- the schema snapshot in the same change as the migration,
- the indexing configuration on every factory route that lists an entity,
- a full `error`-severity override block for the `om-ds/*` rules in `eslint.ds.config.mjs`, as
  every new module must add,
- its features in `acl.ts`, the same features in `defaultRoleFeatures` of `setup.ts`, and, for
  existing tenants, `yarn mercato auth sync-role-acls` in the enabling instructions; phase 4 adds
  `defaultCustomerRoleFeatures` only if the customer login option is used,
- a `privacy.ts` and a `data-exit.ts` at the module root, with the handler and the retention
  schedule they name (Privacy, retention and data exit, below),
- a row for this spec in the index of `.ai/specs/README.md` (added with the update of 17 December).

### Privacy, retention and data exit

Since #12643 (merged on 17 December 2026) every module declares its own privacy and data-exit
contracts: the root `AGENTS.md` asks for a module-root `privacy.ts` and `data-exit.ts` in every
new module, and the guide is `apps/docs/docs/framework/modules/privacy-and-data-exit.mdx` with
`.ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md`. The review of 17 December
2026 asks this specification to say what the module declares. The names below are the ones on
`main` at `2982fa536a`; nothing here invents a field.

Both files are found by the generator and attached to the module. The runtimes that act on
them — subject export and erasure, the retention runner, tenant purge, tenant return — live in
Enterprise modules and read every module's declarations. So the module changes nothing under
`packages/enterprise` or in `packages/core/src/modules/configs`, imports nothing from
`@open-mercato/enterprise` (a core test scans every other package for that), and its declarations
and handler are inert in an installation without Enterprise.

**`privacy.ts`** exports `privacy`, a `PrivacyModuleDeclaration` from
`@open-mercato/shared/modules/privacy`, also as the default export. Phase 1 stores personal data of
two kinds of subject, so it declares two entries of `dataClasses`:

```
id                           subjectKinds           identifierKinds     tables
bookings.customer_bookings   customers:person       person_id           bookings_targets,
                                                                        bookings_bookings
bookings.staff_subjects      staff:team_member      team_member_id      bookings_subjects,
                                                                        bookings_participants
```

What is personal in them: a target's name and its link to a customer (7.4) and a reservation's
note (7.1), for a person in `customers`; the copied name on a subject row whose provider is
`staff` (7.3) and the reservations that member takes part in, for a team member. Both classes
name the same `handler`, `bookingsPrivacyHandler`, with `eraseMode: 'anonymize'`,
`erasePhase: 'dependant'`, `supportedEraseModes: ['anonymize']`, `capabilities: ['export',
'erase']`, a `labelKey`, and a `retentionPolicy` of `{ mode: 'controller_managed', reason }`:
phase 1 deletes no reservation by age, so how long reservations are kept is the controller's
decision, and the reason says so. The privacy coverage check requires a retention policy on every
class and `identifierKinds` on every class with a subject.

Every other table of the snapshot goes into `exemptTables` with its reason — the check allows no
unclaimed table and no baseline entry: the settings, categories, holidays, policy exceptions,
source and provider settings (configuration, no person); `bookings_scan_state` and
`bookings_reported_conflicts` (bookkeeping, identifiers only — section 9); and
`bookings_idempotency_keys` (a key, a payload hash and a reservation id — section 4 — aged out by
the schedule below). Every table has `tenant_id`, so none needs a `tenantPurge` entry in phase 1.
A table a later phase adds is classified in that phase.

**The handler.** `bookingsPrivacyHandler` is a `PrivacyHandler`, registered in the module's
`di.ts` as a scoped service built on the request's entity manager — the pattern of
`staffPrivacyHandler` and `checkoutPrivacyHandler`. It serves both classes and tells them apart by
the kind of the subject in the request (`request.subject.kind`), as `staff`'s handler does; an
export request carries no class id, and on erasure the optional `classId` is read only as a
cross-check.

```
exportSubject   customers:person — the targets linked to that person and their reservations:
                names, dates, statuses, notes, decrypted for the export
                staff:team_member — the subject row of that member and the windows of the
                reservations the member takes part in, without the targets' names
eraseSubject    anonymize, never delete, so occupancy history stays whole:
                customers:person — the target's name becomes "Removed person", its customer
                link is cleared, the notes of its reservations are emptied
                staff:team_member — the copied name on the subject row becomes "Removed
                person" and the subject is taken out of use; its participant rows stay
```

Dates, durations, statuses and identifiers are kept, so reports and the timeline of the past do
not change; the person can no longer be read from them. The handler writes with the entity
manager directly, as `staffPrivacyHandler` does, and not through the module's commands: a command
refuses every write on a closed reservation except a status change (422 `booking_closed`,
section 12), so the notes of completed and cancelled reservations could not be emptied, and a
command would store the old name again in its undo snapshot. So an erasure emits no reservation
event, sends no notification and cannot be undone. What is derived from the changed rows is
scrubbed by the platform's own `post_erase` classes — those of `query_index` and `search`, which
own `entity_indexes` and `search_tokens`, and that of `audit_logs`, which owns the action log
where earlier undo snapshots live. The module declares no `post_erase` capability of its own,
because it keeps no derived store of its own. This reading of who scrubs what is ours, from the
declarations on `main`; the erasure test below is what confirms it. A test asserts
that after an erasure the old name is found neither in the module's tables nor through search, and
that the notes of a completed reservation are emptied too (section 13).

"Removed person" is the product's wording (P5 of section 21); the handler writes it from the
module's translations in the platform's default locale, because it is stored, not rendered. Taking
an erased member's subject out of use is confirmed by the owners (P8).

**Every person this module books is linked** to a person in `customers` (7.4), so a request for
that person finds all their targets. A target of kind `other` holds no person by definition; the
form says so where the kind is chosen.

**Operational retention.** Expired idempotency keys are the one thing phase 1 ages out. The module
declares it as an entry of `privacy.operationalRetention` — key `bookings:retention-prune`, tables
`['bookings_idempotency_keys']` — and registers it from `seedDefaults` in `setup.ts` with
`registerModuleRetentionSchedules` (`@open-mercato/shared/lib/retention/schedule`), which creates
one system-scoped schedule on the shared `retention-prune` queue, daily by default. A worker of
the module on that queue deletes the keys past their expiry, the pattern `webhooks` uses. The
function does nothing, and does not throw, when the scheduler is not installed; then keys are
still deleted on insert and ignored on lookup (section 4). Existing installations get the schedule
from the platform's upgrade action that registers every module's declared schedules.

**`data-exit.ts`** exports `dataExit`, a `DataExitModuleDeclaration` from
`@open-mercato/shared/modules/data-exit`, also as the default export. Tenant return is deny by
default: `gdprReturn.entities` lists, per entity id of the module, the `allowFields` that leave —
top-level columns, never `tenant_id`. Phase 1 has none of the module's three `jsonb` snapshots
(section 7), so it needs no `allowNestedPaths`; the phases that add them declare the paths.

```
gdprReturn.entities   reservations, participants, targets, subjects, subject categories, settings,
                      holidays, policy exceptions, source and provider settings — each with its
                      business columns in `allowFields`
exclude               idempotency keys, scan state, reported conflicts — each with its reason:
                      short-lived or derived bookkeeping that means nothing outside the installation
```

`exclude` sits at the top level of the declaration and is keyed by entity id, like
`gdprReturn.entities`. The review named `denyFields` or `exclude` for the payload hash of the
idempotency keys; the whole entity is excluded, so a `denyFields` entry for it would never be
read and the module declares none. The module ships `__tests__/data-exit.test.ts`, written by hand as
each module's is: the declaration validates, every entity and every table of the snapshot is
either returned or excluded, every allowed field is a real column, is not `tenant_id` and does not
look like a secret, and a projected row carries the allowed fields only.

**Outbound calls.** A docs test lists every workspace package either in the outbound-flows table
of `apps/docs/docs/deployment/gdpr/sub-processors.mdx` or in
`apps/docs/__tests__/gdpr-no-outbound-packages.json`. Phase 1 calls nothing outside the
installation, so step 2 adds `bookings` to the JSON file with its reason (section 22). A later
phase that sends e-mail or talks to a calendar moves the package to the table.

### Enabling and disabling

The module's migrations only create new tables and touch nothing that is already in the database
— so enabling it on a running installation is safe. Permissions for the default roles are created
by the module setup that the platform runs when a tenant is created; it seeds no settings and no
records, because nothing can be created before the zone is chosen. Demo data, where an installation
wants it, comes from the platform's example seeding, which saves settings with a zone first. For an
installation that already exists, the platform commands for seeding defaults and syncing role
permissions do the same — we list them in the enabling instructions.

Enabling, in order:

1. **Set the organization's time zone** on the settings screen. Until then creating a target or a
   subject, every reservation write and the timeline read answer 409 `settings_required`; lists,
   categories and the settings save itself work (section 7.5). This is the one step nobody can skip.
2. For an existing installation, run the platform's commands for seeding defaults and syncing role
   permissions.
3. A custom dispatcher role needs `audit_logs.undo_self` next to `bookings.manage_bookings`, or its
   users get no "Undo" (section 12, Undo). The default roles have it.

Everything else needs no step: the other settings have built-in defaults until the first save, and
the scan's single system-scope scheduler entry is registered by the module's `seedDefaults` hook,
upserted by its fixed UUID on every tenant's run (section 5). An organization added after the module is enabled is handled the same way as the first
one — it, too, starts by choosing its zone.

Disabling is deactivation. Tables and data stay, and nothing outside the module depends on them.

The expansion function in `planner` (section 5) reaches `main` before phase 1, in a preparation
pull request (section 22), so there is no release of the module without it and no version check is
needed.

Each later phase ships as its own change: its migration adds tables and nullable columns, its
setup adds permissions to the default roles, and the feature's screens show only to users who
hold its permissions.

The dependencies are listed once, in section 5. Two points matter for enabling. Only `resources`
and `planner` are required, and the generator checks they are enabled. An installation that
reserves only equipment can run without HR, but then planner refuses rule writes, so inspections
and breakdowns cannot be entered from our screen until planner gets an access path that does not
need HR — planner's limitation, stated in section 5. And an installation without the scheduler
gets no notifications from the scan.

## 15. Dependencies and conventions

### Which direction we reach

The module reads from the availability schedules and from the subject registries. It writes there
only when it creates a thing that should live in that place: a person in HR, equipment in the
resources registry, an unavailability window in the schedules. It never copies its own truth
there — reservations, occupancy and conflicts stay with the module.

### No table relations across module boundaries

For foreign records we keep only the identifier, without joining tables through the relation
mechanism. When a query must reach across a module boundary — for example to sort reservations by
subject name — the join is given in that specific query, not declared once for good. When a
foreign record must be read by identifier — for example a subject's schedule — the provider
plugin reads it through the platform's query engine by the entity's string id — `resources`
always, `staff` behind a module check (section 6); never by importing an entity class.

### Writes

Every change goes through a command. What happens after it — sending an event, clearing the cache
— fires only after the write commits, never during it.

Input is validated with a schema, and every query filters by organization and tenant.

### The core does not know where data comes from

The conflict engine and the working-day arithmetic know nothing about routes, commands or the
database. The write and read layer sits above them and follows the rules of the project it lives
in.

So the core moves without changes, and only what surrounds it is adapted.

## 16. Services from the catalog

Phase 3.

### What a service is

A service is something a customer pays for and that takes people and things for a stretch of
time: a dental check-up, a hotel night, a machine with an operator for a day. It is a product in
`catalog` — the price, the description and the promotions already live there. The module adds
only what booking needs: how long the service takes and what it requires.

Any product type can be a service. A product becomes bookable when it has a booking definition;
without one it is a product like any other and the module does not see it.

### What the module stores

The booking definition is the module's own data, keyed by the product identifier — no relation
to the catalog table, the same rule as everywhere else (section 15).

`bookings_services`

| Column | What it holds |
|---|---|
| product | identifier of the catalog product |
| duration | the default duration, with its unit — working days, minutes or days (sections 4, 18) |
| price basis | whether the catalog price is per reservation or per unit of the duration |
| buffer | optional time after each reservation, in minutes (section 18) |
| day | optional definition of a day for the unit `days` (section 18) |
| in use | whether new reservations of this service can be made |
| definition key | for a service seeded from code: the stable key of its definition; empty for one made on screen |
| seed checksum | for a seeded service: the checksum of the definition as the last seed wrote it |

`bookings_service_requirements`

| Column | What it holds |
|---|---|
| service | which service it belongs to |
| role | the participant role it fills: performer, place, supporting equipment (7.2) |
| source | where a matching subject comes from: a role in `staff`, a resource type in `resources`, or a fixed list of subjects |
| reference | the role or the resource type, when the source is one of them |
| allowed subjects | an optional list that narrows the source to chosen subjects |
| count | how many subjects of this kind the service needs; one by default |
| strategy | the picking strategy for this requirement's pool; `round_robin` by default (sections 17, 20) |

A dental check-up is three rows: one performer from the role "dentist", one performer from the
role "assistant", one place from the resource type "surgery". A hotel night is one row: one place
from the resource type "double room".

Why the module's own tables and not custom fields on the product: a requirement is a list of
structured rows, and custom fields hold flat values. And the rule "who is needed for this" is
booking logic — it belongs to the module that owns reservations, not to the catalog.

### Where it is edited

On the product screen of `catalog`. The module injects a "Booking" section into the product form
through the form extension host that `catalog` already declares for it (`crud-form:catalog.product`)
— the catalog does not know about
reservations, and the user does not leave the product to make it bookable. The section saves
through the module's own commands.

### Services defined in code

A product module — a clinic, a hotel — can ship its services in code, so a new organization starts
with them instead of an administrator entering each one:

```ts
import { defineBookableService } from '@open-mercato/bookings/modules/bookings/lib/services'

export const checkup = defineBookableService({
  key: 'clinic.checkup',
  product: { sku: 'CHECKUP' },
  duration: { value: 30, unit: 'minutes' },
  priceBasis: 'per_reservation',
  buffer: 10,
  requirements: [
    { role: 'performer', source: 'staff_role', reference: { name: 'Dentist' } },
    { role: 'place', source: 'resource_type', reference: { name: 'Surgery' }, strategy: 'round_robin' },
  ],
})
```

The definition is typed and covers every column of the two tables: the product, the duration and
its unit, the price basis, the buffer, the definition of a day, and each requirement with its
role, source, reference, allowed subjects, count and picking strategy (section 17).

**References.** A product is found by its SKU or its handle, each unique in an organization in
`catalog`; when a definition gives both, they must find the same product. Roles in `staff` and
resource types in `resources` have no stable code, only a name, and a role's name is not unique
across teams. So a requirement finds its role or type by name, ignoring case, among the
organization's non-deleted ones, through the provider plugin of its source (section 6): both
plugins through the query engine — the `resources` plugin over the resource types, the `staff`
plugin over `staff:staff_team_role`, behind the same module check as its other reads. A module that created the role or type
itself passes its id instead: a definition can be a function of the seed's context, returning the
definition with `reference: { id }`. A reference that finds nothing or more than one — two teams
each with a "Dentist" — skips that service with a logged warning naming the key and the reference;
the other services are seeded. So a module that seeds services seeds its products, roles and
resource types first, in the same hook, and a role an administrator renames later no longer
matches, which only skips that service on the next seed.

**Seeding.** The product module calls `seedBookableServices(ctx, [checkup, cleaning])` from its own
`seedDefaults` in `setup.ts`. The platform runs that hook when a tenant is set up — for its first
organization — during onboarding, and on `mercato seed:defaults` for every existing organization.
An organization added later to an existing tenant gets no `seedDefaults`; a product module that
wants it seeded at once calls the same function from a subscriber on
`directory.organization.created`. The function writes through the module's service commands — the
same commands as the product screen — inside the organization's scope, with no user, so the audit
log shows the seed and the module's events fire. It is idempotent: it looks a service up by
definition key in the organization, deleted rows included, and then by product.

The checksum is taken over what the seed writes, after references are resolved: the product id,
the duration and its unit, the price basis, the buffer, the definition of a day, and each
requirement in order with its role, source, reference id, allowed subject ids, count and strategy.
It leaves out `in use` and custom fields. The same function computes it from a stored row, so the
two are comparable. A seed's update writes only the fields the checksum covers, so a service an
administrator took out of use stays out of use; a create sets `in use`. When a resolved product id
differs from the row's — a SKU moved to another product in `catalog` — the seed skips the service
and logs it rather than moving the service onto another product. Two seeds running at once — on
onboarding and `mercato seed:defaults` — can meet on the unique key; the one that loses treats it
as "row exists", logs and goes on, so one service never aborts the rest of the hook.

```
no row with the key or product      create it, with the key and its checksum
a row for the product, no key       made on screen by an administrator: leave it, log the skip
a row for the product, another key  another definition owns that product: leave it, log the skip.
                                    A definition key is permanent; renaming it makes a new
                                    definition, which then meets this row
row unchanged since the last seed   the checksum computed from the row equals the one stored at
                                    the last seed: update it to the new definition and store the
                                    new checksum; nothing to do when the definition did not change
row changed by an administrator     the checksums differ: leave it, log the skip for that
                                    organization
row deleted by an administrator     leave it deleted
definition gone from the code       nothing; the seeded service stays as it is
```

The seed's update carries the row's last change date as read, under the same optimistic locking as
a screen save. When an administrator saves in between, the update fails with a conflict, and the
seed counts the row as changed by an administrator.

**Precedence.** An administrator's change wins over the code: once a seeded service is edited on
screen, later seeds leave it alone. The code wins only over its own earlier version. An
application decides whether a product module seeds at all, through the platform's standard
override of setup hooks in `modules.ts` (`overrides.setup.seedDefaults: false` on that module's
entry). To ship other definitions, it turns that seed off and seeds its own from its own module;
two seeds that write the same keys would overwrite each other on every run, so one seed owns a
key. Changing a definition never touches reservations already made (7.5).

### A reservation of services

A reservation holds zero or more services, as lines. A visit for a check-up and a cleaning is one
reservation with two lines, not two reservations and not a bundle product made for that
combination. A reservation with no line stays valid — everything from phase 1 works as before.

`bookings_booking_services` — one row per line:

| Column | What it holds |
|---|---|
| reservation | the reservation the line belongs to |
| position | the order of the line in the visit, from 1 |
| service | the service it books |
| service name | a copy of the name, taken when the line is added |
| duration | the line's duration, copied from the service and changeable on the line, in the reservation's unit |
| requirements | a copy of the service's requirements taken when the line is added — role, source, reference, allowed subjects, count, strategy — written once and read whole |
| price | unit price net and gross, currency, price kind and line total net and gross, copied when the line is added; empty when the product has no price that applies |

The requirement copy is the third write-once snapshot of the module next to the two proofs of 7.1,
so it is `jsonb` for the same reason. It makes a reservation independent of later changes to the
service: adding or removing a line merges the copies on the lines, never today's definitions (7.5).
The lines are saved whole with the reservation and replaced on each save, so their rows are removed
for real, like the holidays (7).

**One window, one after another.** The lines run one after another inside the reservation's single
window. The reservation's duration is the sum of the lines' durations plus a manual adjustment,
zero until a user changes the total by hand; its buffer (section 18) is the largest buffer of its
lines and comes once, after the window. All lines of a reservation share one duration unit —
minutes, working days or days — one definition of a day for the unit `days` (section 18; a
service's definition of a day applies, not its subject category's), and one currency; a line that
differs is refused with 422 `service_unit_mismatch`, `service_day_mismatch` or
`service_currency_mismatch`. The total is the sum of the line totals, net and gross; a line with
no price marks the total incomplete instead of counting as zero.

**Requirements merge.** The reservation needs the requirement copies of all its lines, merged, in
line order. Two requirements merge when they ask for the same participant role from the same source
and reference: the merged one takes the larger count, not the sum, the allowed subjects both lines
accept — their intersection, or all when neither narrows them — and the strategy of the earlier
line. An intersection that leaves nobody is refused with 422 `requirements_conflict`. A check-up
needs a dentist and a surgery, a cleaning a dentist, a hygienist and a surgery: the visit needs one
dentist, one hygienist and one surgery. Requirements with a different participant role stay
separate even when they point at the same staff role — a performer and an assistant both from
"Dentist" are two people. For the source "a fixed list of subjects" the list itself is the
reference: two such requirements merge only when their lists are equal as sets, order ignored, so a surgery from {A, B}
and an X-ray room {R} stay two places. Each participant row records the merge key of the
requirement it fills — participant role, source and reference — not a row of one service, so removing a line never
orphans a participant another line still needs (section 17).

**Everyone for the whole window.** Every participant is busy for the whole window, also one needed
by one line only: the hygienist above is booked for the check-up too. Booking a participant only
for its own line's part of the window is not in this version; it needs a window per participant
and changes the conflict engine, so it is left for later.

When a reservation of services is made:

1. each line copies its duration from its service; the user can change it on the line,
2. each merged requirement turns into participants with the requirement's role — chosen by the
   user, or picked from the pool by the module (section 17),
3. the reservation is free only when every participant is free in the window. This needs no new
   rule: the engine already counts each participant separately, and a reservation is in conflict
   when at least one participant is (7.2). The locks are taken in every mode, in a fixed order, as
   for any reservation with several participants (section 9).

**Changing the lines later.** The lines are part of the reservation's write input — the form's save
and the create and update commands take the whole list, in order (section 12). One save is one
command, one undo entry and one `bookings.booking.updated` event. The card and the timeline bar show
the lines in order, so a reservation reads as the several things it is.

```
remove a line    the duration loses that line's duration and keeps the manual adjustment; the start
                 stays and the end moves earlier; a total below one unit is refused with 422
                 `duration_too_short`; a merged requirement no remaining line needs removes its
                 participants; a count that drops removes the participants the user unticks in
                 the form, or, when the write names none, those added last
remove the last  the reservation keeps its window and participants and becomes one without
line             services: no price, the adjustment folded into its duration, and the
                 participants' merge keys cleared, so a later first line matches them again
add a line       the duration grows by the line's, the end moves later; the write is checked like
                 a resize (section 9, section 20); a new or larger requirement adds participants,
                 chosen or picked. After the merge, existing participants are checked against the
                 merged allowed subjects: one outside them is replaced by a pick when it was
                 picked automatically, otherwise the write is refused with 422
                 `requirements_conflict` naming it
first line on a  the line must match the reservation's duration unit and definition of a day, or
reservation      the write is refused with `service_unit_mismatch` or `service_day_mismatch`; the
without lines    duration so far becomes the manual adjustment, so the visit grows by the line.
                 Participants added by hand, which carry no merge key, are matched first: one with
                 the requirement's participant role that belongs to its source and reference gets
                 its key and fills it, so the line does not add a second dentist
reorder lines    nothing else changes: the window and the participants stay
change a line's  the reservation's duration changes by the difference; the line total is
duration         recomputed from the line's copied unit price
resize on the    with one line, the line's duration follows, and so does a per-unit total — a
timeline or form fourth hotel night costs a fourth night; with several lines, the manual adjustment
                 takes the change, the line totals stay, and the card shows that the duration
                 differs from its lines
```

A reservation that is paid (phase 4) keeps its lines and their totals: adding or removing a line,
changing a line's duration, and an undo that would restore other lines are refused with 409
`booking_paid`. A move or a resize of a paid reservation, which staff may still make (section 19),
changes only the manual adjustment and never recomputes a line total, and the card shows that the
duration differs from what was paid. So a paid total never changes silently; an extra service is a
new reservation. A
line added to an unpaid request from a page is a change after the request like any other (section
19): an awaiting request stays awaiting and a confirmed one goes back to it, the customer gets the
proposed change, its waiting time restarts, a payment link already sent is set inactive, and staff
confirm it in a separate step.

Changing a service's definition later does not touch reservations already made — the same rule as
for settings (7.5).

### Price

When a line is added, the module loads its product's price rows from `catalog` and lets the catalog
pricing service pick the one that applies — that service selects among rows it is given, it does
not look products up — and stores a copy on the line: the unit price net and gross, the currency,
the price kind and the line total net and gross. A copy, because the catalog price changes later
and a reservation keeps the price it was made at. The reservation's total is the sum of its line
totals, net and gross separately, in their one currency, so lines whose price kinds display net
and gross never mix. A reservation with no line has no price. Charging the customer — a payment link through
`checkout` — is phase 4 (section 19).

Each line's service price basis decides its total. Per reservation: the line total is the price.
Per unit: the price times the line's duration in the service's unit — three hotel nights are three
times the night price, two rental days twice the day price. Changing a line's duration recomputes
its total from its copied unit price, not from today's catalog.

### When the catalog module is disabled

Reservations of services stay, with their copied lines and prices. New lines cannot be added, and
the booking section is not injected anywhere.

## 17. Pools and automatic picking

Phase 3.

### What a pool is

A pool is a requirement that names a kind of subject instead of one subject: "any dentist", "any
surgery", "any double room". It comes from a service requirement (section 16) or is given
directly in a write command.

The members of a pool are the subjects on our list (section 6) that are in use and whose provider
record has the asked role or resource type, narrowed to the allowed subjects when the requirement
lists them. Roles come from `staff`, resource types from `resources`.

Providers get a fifth question for this: **which of these subjects belong to this role or type**.
The `resources` plugin answers it through the query engine, filtering on the resource type, a base
column read live. The `staff` plugin answers through the query engine too (section 6): a team
member's roles are stored as a list inside one column, `role_ids`, and the engine filters it with
its overlap operator, the way `staff`'s own member list filters by role. An earlier version said
the engine could not filter by containment; it can.
A provider that has no roles or types answers with an empty pool.

### How a subject is picked

The user can always pick a member by hand. When they do not, the module picks, on the server, in
the write command:

1. the candidates are the members free in the window, its buffer included (section 18): no
   overlapping open reservation, which the module counts itself, and nothing the availability
   service (section 20) marks busy — by default no unavailability window and, in phase 2 and
   later, inside working hours; other modules add their own sources of busy time, and an
   application can replace the set of sources (section 20),
2. among them the module takes the next one after the one picked last time for this pool, in a
   stable order of members — round robin,
3. a requirement with a count of two takes two different members; one subject never fills two
   requirements of the same reservation (7.2).

The pointer "picked last time" is kept per pool in `bookings_pool_cursors` and moves in the same
transaction as the write. A cancelled reservation does not move it back.

Round robin is the default strategy, not the only one. The picking strategy is a registry
(section 20): a product can register "least booked this week" or "the one closest to the site"
without changing the module.

### Under concurrent writes

Two customers can ask for the last free dentist at the same moment. So the pick runs inside the
write transaction, after taking the locks on all members of the pool in a fixed order, by subject
identifier — the same rule as for several participants (section 9). Pools are lists of people or
rooms, not thousands of rows, so locking the whole pool is cheap. Under `advisory` the locks are
taken too, because a pick that hands the same dentist to two visits is wrong in any mode.

### When nobody is free

The write fails with 409 `pool_exhausted`, naming the requirement and the window. The module does not
pick a busy member and report a conflict instead — a pick is a promise that the subject is free.
The user can still choose a busy member by hand; then the normal conflict rules apply.

### After the pick

The participant row records which requirement it fills and whether it was picked automatically.
Moving or resizing the reservation later keeps the participants; if one of them is busy in the new
window, that is a conflict like any other. The module does not re-pick on its own — that would be
a cascading move (section 4).

### Free slots

The same availability service gives one more read: **free slots** for a service, or several
services in order as one visit (section 16), in a date range, on a grid —
the starts at which every requirement has a free member. Staff use it to find the first free
date; the public page uses it as its only source of slots (section 19). It runs on the committed
state of the database, never on the search index, and the range is capped at ninety days.

### One question in three places

"Is this subject free in this window" is asked in three places, and all three ask the
availability service (section 20), next to the module's own overlap count:

```
free slots read       which starts have a free member for every requirement
automatic pick        which member of the pool is free
write (under locks)   which conflicts the window gives, and whether one of them blocks
```

The reads are stricter than the write. Free slots and the automatic pick take only windows with
no conflict of any kind: an unavailability window or a doctor's meeting hides the slot, although
under `advisory` it would only warn. The write applies the conflict mode and each kind's severity
(section 9), so a user who picks a busy member by hand gets a warning, not a refusal, where the
mode allows it.

No path keeps its own copy of the rules. A rule checked only in a command interceptor would show
a slot that the write then refuses. So a product rule that makes a subject busy — a doctor's
meetings in an external calendar, a machine's maintenance plan — is an occupancy source of the
availability service (section 20), not an interceptor. A slot shown is a slot the write accepts,
unless the data behind it changes first — another reservation, a new unavailability window, a new
busy interval from a source — or a product's write check refuses it (section 20, Writes). A slot marked `unknown` is offered to staff only, who pick the member
by hand.

## 18. Time: minutes, working hours and the definition of a day

Phase 2, except the definition of a day, which comes with phase 3.

### Reservations in minutes

The duration unit `minutes` is in the model from phase 1 (section 4). In phase 2 the screens and
the commands accept it. The user gives a start date and time in the target's zone and a duration
in minutes; the end is the start plus the duration, in real time, not in working time. A reservation
in minutes does not skip free days — a ninety-minute visit on a Saturday is ninety minutes on that
Saturday.

The working-day rules of section 8 stay for reservations in working days. Half days exist only
there.

### Comparing reservations of different units

Two reservations in working days are compared as dates (section 8). As soon as one side is in
minutes, both are compared as instants: a reservation in working days then occupies whole days in
its target's zone — from the start of its first day to the start of the day after its last one —
so it conflicts with a ninety-minute visit on any of those days, and two visits on the same day
conflict only when their hours overlap. No unit needs its own rule.

An unavailability window is compared the same way. For a reservation in working days the
day-of-window rule of section 8 still applies. For a reservation in minutes the window is compared
as it is stored, with one exception: an all-day window blocks the whole day the rule of section 8
gives it, in the subject's zone, so a Monday leave stored at UTC midnight blocks all of Monday for a
subject in Warsaw, not Monday 02:00 to Tuesday 02:00.

### Buffers

A subject category can carry a buffer after each reservation, in minutes: the time a room needs to
be cleaned, a machine to be checked. For conflicts a reservation occupies its window plus the
buffer; on the timeline the buffer is shown as a lighter tail of the bar, not as a reservation. A
service can carry its own buffer, which wins over the category's.

### Working hours

A subject can work only at certain hours: a doctor from 8 to 16, a surgery open on weekdays. These
hours already live in `planner` as availability rules, entered on the `staff` and `resources`
screens. The module does not keep its own hours.

The planner rules the module already loads (section 5) give a second answer: **the working
windows** of the same subjects in the same range. Recurring availability rules are expanded by the
availability function `planner` already has, using `respectTimezone: true` for declared-zone
rules and the existing weekly-template option where applicable. Existing callers keep their defaults. One-off availability rules are not: that function
turns a one-off availability day into a full calendar-day window and drops its hours, so a doctor working
10:00–14:00 on one Saturday would look available all day. A second pure function of the same file
expands one-off availability rules on its own path, as stored, start plus duration — the same way the first one expands
one-off unavailability (section 5). A subject with no availability rules has no working
hours — the module then does not check them and says so once, the same way as when `planner`
cannot be read.

A reservation outside working hours is a conflict of its own kind, `outside_working_hours`. It
warns and never blocks: under `advisory` and `reject` it only warns, under `confirm` it needs a
confirmation like every warning (section 9). Unlike a conflict with unavailability, it never refuses
under `reject`. A reservation in
working days is checked by the day: it warns only when the subject does not work at all on one of
its days.

### The definition of a day

A hotel night does not run from midnight to midnight: a guest arrives at 15:00 and leaves at 11:00
the next day, and the room is cleaned in between. A machine rented "per day" may run from 7:00 to
19:00.

So a service or a subject category can define its day: a start time and an end time, where the end
can fall on the next calendar day. A duration in the unit `days` then counts such days: three
hotel nights from 1 June are 1 June 15:00 to 4 June 11:00. The unit `days` is the third value of the
duration unit, added in phase 3. It counts calendar days, not working days — a hotel works on
Sundays. The default day, when nothing is defined, runs from midnight to midnight in the target's
zone.

The engine needs nothing new: the window is turned into instants at the edge, and the engine
compares instants. Two stays where one guest leaves at 11:00 and the next arrives at 15:00 do not
conflict.

### On the timeline

Reservations in minutes and in days with a defined day are drawn at their real hours. On the day
scale a short bar is drawn at least as wide as a quarter of a day, so it can still be grabbed. The
hourly scale comes in phase 2 (section 11).

## 19. Public booking pages

Phase 4.

### What it is

A page where a customer books a service without calling: they pick the service, optionally the
person, a free slot, and leave their details. Staff confirm the request. It works the way payment
links in `checkout` work — staff create a page, get a link and share it — and the way public booking
tools like cal.com and Calendly work for the customer. A request books one service, so it makes a
reservation with one line; staff can add lines to it before confirming, which is a change of time
the customer is asked about (section 16). Several services
chosen by the customer are left for later.

It is a second entry next to the staff screens, not a reversal of the module. Everything a staff
write does — conflicts, pools, the working calendar, price — applies the same way.

### The page

`bookings_pages`

| Column | What it holds |
|---|---|
| slug | the address of the page; unique in the installation |
| services | which services can be booked on it |
| subject choice | whether the customer picks a person from the pool or the module picks one |
| lead time | the minimum time between now and the start of a slot |
| horizon | how far ahead slots are offered; at most ninety days |
| grid | the step between slot starts, in minutes |
| confirmation | whether staff confirm each request; on by default |
| confirm within | how long a request waits for confirmation |
| payment | none, or a payment link after confirmation |
| account | whether the customer must log in with a customer account |
| keep requests | how many days declined and expired requests keep their contact details; ninety by default |
| active | whether the page takes requests |

Defaults: no login, a fifteen-minute grid, two hours of lead time, sixty days of horizon, confirmation
on, twenty-four hours to confirm, no payment.

### The flow

```
customer opens /book/{slug}          services from the page, prices from the catalog (16)
customer picks a service and a slot  free slots read (17), computed on the server
customer leaves details              name, e-mail, phone, consents
server writes the request            the public request command, with an idempotency key (below)
customer sees "request received"     what they booked, and that it waits for confirmation
staff confirm or decline             one click on the reservation
customer gets an e-mail              confirmed with the details, or declined
```

### Confirmation

A reservation made from a page has a confirmation state: awaiting, confirmed, declined, expired. A
reservation made by staff has none — it needs no confirmation.

An awaiting request **holds the slot**: it is an open reservation, and the next customer does not
see that slot. Otherwise two customers would get the same slot and one of them a decline.

### Expiry

A request nobody confirms within the page's time expires: it moves to expired, which closes the
reservation as cancelled, frees the slot and sends the customer an e-mail. Staff get a notification
when a request arrives and once more when it is close to expiring.

Expiry has its own trigger, not the scan — the scan processes each zone once per local date
(section 9), so a twenty-four-hour expiry tied to it could be a day late. When a request is
written, the module puts two delayed jobs on a queue of their own, `bookings-requests` —
"close to expiring" and "expire", each delayed by the time left to its instant (the queue takes a
delay, not a date). A job that finds the request already confirmed or declined does nothing. The
queue is separate from the scan's, so a long scan run, which works one organization at a time, never
holds expiry back. As a safety net for a lost job, every hourly tick of the scheduler entry also
expires the overdue requests of every organization. So a request expires on time, and at worst an
hour late when its job was lost.

**How a request ends.** Confirming keeps the reservation open and marks it confirmed. Declining
and expiring both close the reservation as cancelled, free the slot and soft-delete the provisional
target (The customer, below); declining emits `bookings.booking.declined` and expiring
`bookings.booking.expired`, each with the cancelled status in its payload — not a second
`.cancelled`. Confirm and decline are not undoable: each sends the customer an e-mail that cannot be
taken back, so a mistaken decline is put right by booking the customer again. The request's
idempotency key lives in `bookings_idempotency_keys` with the page as its scope (section 4) — one
store of keys, not two.

### Changes after the request

Changing the time, the person, the room or the service lines of an awaiting or confirmed request
that is not paid sets it back to awaiting, because the customer agreed to something else. The
waiting time starts again from that change: the module puts two new delayed jobs on the queue, and
the old ones find a newer version of the request and do nothing. The customer gets an e-mail with
the proposed change. The request keeps the id of its current payment link, and the change clears
it, so a link already sent is superseded at once. After the commit the module also sets that link
inactive through `checkout`'s link update command; `checkout` refuses the edit while a customer is
in the middle of paying, so the module retries on the queue until it passes. A transaction that
completes on a superseded link never marks the request paid; staff see it and decide. Confirming
again creates a new link for the current gross total.

A paid reservation stays confirmed when staff move it: setting it back to awaiting would leave a
customer who paid with an unconfirmed visit. The customer gets an e-mail with the new details. Its
service lines and their totals do not change (section 16); when the duration now differs from what
was paid — a longer stay — the difference is shown to staff and is not charged or refunded by the
module (see Payment).

### Who writes

The page has no logged-in user. The module follows the pattern `checkout` already uses for its
public payment route: the route declares no authentication, finds the page by its slug, takes the
tenant and the organization from the page — never from the request — and runs the module's own
request command with a command context that has no user and is scoped to that organization. It
does not use a system actor, which the platform reserves for paths that are not HTTP, and it needs
no API key or service account.

That command is the only command reachable from a route without authentication — the scan, the
expiry jobs and the retention clearing also run without a user, but from the queue — and it checks everything
itself: the page is active, the service is on the page, the slot is free under the locks. It
writes the reservation and the request; it does not create or change anything in `customers`
(see The customer). No public route writes to a table directly.

### Protection

- a rate limit per address and per page, through a module-local wrapper over the platform's
  rate-limit helper, as `checkout` does, and a check of the request's origin against an allowlist
  read from `BOOKINGS_ALLOWED_ORIGINS`, falling back to `APP_URL` and `NEXT_PUBLIC_APP_URL` —
  the same shape as `checkout`'s,
- an `Idempotency-Key` header required on the public submit, as `checkout`'s public submit does,
- the idempotency key from phase 1, scoped to the page (section 4), so a double submit gives one
  request and a reused key with other details is refused,
- the slot is checked again in the write transaction, under the pool locks (17); a slot taken a
  second earlier gives a clear "this slot was just taken" instead of a second booking. The recheck
  uses the read rule of section 17, not the write rule: any interval of any source, of any
  severity, or an `unknown` answer of a product source makes the member busy, with the same
  answer; `planner` unreadable at the recheck gives the same answer — a customer can
  neither land on a doctor's meeting that only warns nor be asked to confirm (section 20),
- the free slots read on the public route covers at most fourteen days per call; the page moves
  through the horizon week by week. The cost of one call is bounded: one bulk read of the
  occupancy and the windows of the pool members over those days, then the grid computed in memory
  — at most fourteen days times the starts of one day, times the requirements of the service,
- when `planner` cannot be read, the page offers no slots at all — fail closed. The staff screens
  warn in that case instead; a customer must never get a slot that is not really free,
- a CAPTCHA is not built in; it can be added through an extension point of the form (section 20).

### The customer

What a customer types into an anonymous form is a claim, not an identity. If the module linked the
request to the person with that e-mail, anyone could put a visit into someone else's history by
typing their address. So an anonymous request is linked to no one when it is written. Its contact
details — name, e-mail, phone — and the consents stay on the request (below).

A reservation needs a target, so the request gets a **provisional target**: a target named after
the customer and marked as coming from a page request. Provisional targets do not appear in the
target list or in the target picker, so they do not flood it with one entry per request. What
happens to one depends on how the request ends:

```
confirmed, linked to an existing target    the reservation moves to that target; the provisional
                                           one is soft-deleted
confirmed, linked to a new person          the provisional target becomes a normal target
declined or expired                        the provisional target is soft-deleted; the request
                                           row stays, its contact fields until the retention
```

So "one person, one target" (7.4) holds for everything staff see: a returning customer is attached
to their existing target at confirmation, and the provisional one disappears.

**The kind of a provisional target is a point for phase 4.** Phase 1 fixes a target's `kind` when
it is created and requires a person to be linked to `customers` (7.4, P16). A provisional target
has no link, so before confirmation it is neither a valid person nor meant to stay `other`. Phase
4's specification decides between a single change of kind, from a provisional `other` to `person`
at confirmation, and a kind of its own for provisional targets. Phase 1's column holds either
answer, so the point does not hold up phase 1.

A soft-deleted row is still a row, so a provisional target that is soft-deleted does not keep the
customer's name: the same transaction replaces it with a fixed marker, which screens render through
a translation key with the first eight characters of the request's id. From then on the name exists only in the request's contact fields, and
the retention below clears it in one place. Only a provisional target that staff confirm as a
normal target keeps the name — then it is a target like any other, kept by staff's decision.

When staff confirm the request, the confirmation screen shows the targets linked to people in
`customers` that match the e-mail or the phone, and staff choose: attach to one of them or create a
new person. A request cannot be confirmed with its person left unlinked (7.4). A person is created or linked only by staff, through the
normal `customers` commands, with their permissions. `customers` has no tool to merge people today, so a duplicate
created here stays a duplicate; that is stated as a residual risk (section 25).

With the account option on, the customer logs in through `customer_accounts` before booking. Their
identity is then verified, and the target is linked to their person at once.

### What the request stores

`bookings_page_requests`

| Column | What it holds |
|---|---|
| reservation | the reservation it created |
| page | the page it came from |
| contact | name, e-mail and phone as typed; encrypted |
| consents | which consent texts were accepted, in which version, and when; the same proof shape `checkout` keeps for its legal consents |

The contact fields are personal data and are declared in the module's encryption map. When this
section was written the platform had no retention setting for customer data to lean on, so the
page carried its own: **keep declined and expired requests for N days**, ninety by default. Since
#12643 the platform has one: a privacy data class can name a `retentionSetting` with the
`retention` capability, a module can declare `operationalRetention` schedules, and a table can
declare how it is purged with its tenant (`tenantPurge`). Phase 4's own specification therefore
declares the page requests as a data class of `privacy.ts` (section 14) and decides how the page's
"N days" and the platform's retention setting relate — one of them is the bound, not two
independent clocks — and whether the consent proof must outlive an ordinary tenant purge, which is
what the `retained_evidence` kind of `tenantPurge` is for. The mechanics below are the
earlier proposal and are re-read against those contracts before phase 4 is specified. Clearing empties the contact fields of those
requests and keeps the rest — dates, service, consent proof without the person — so reports still
count them. A confirmed request keeps its contact fields as long as the reservation exists; once
staff linked it to a person, that person in `customers` is the record of truth.

Clearing has its own trigger, like expiry, because the scheduler is optional (section 5) and
personal data must not stay forever where it is off. Declining or expiring a request puts a
delayed "clear" job on `bookings-requests`, delayed by the page's retention. The job reads the
page's current retention when it runs: when the retention was lengthened since, it puts itself back
for the rest of the time; when it was shortened, the hourly tick clears the overdue requests
earlier, and without the scheduler they are cleared at the original date. The tick is a safety net
for a lost job, as for expiry.

The contact fields are the only place the module keeps what the customer typed, so clearing them is
enough. Everything else written for a request carries identifiers, not the person:

- the provisional target loses the name when it is soft-deleted (The customer, above),
- the audit entries of `bookings.requests.create`, `.confirm`, `.decline` and of the expiry keep
  identifiers only: each sets `redoInput` in its log metadata to a copy of its input without the
  contact fields, and its snapshots — those its log builder returns and the before and after
  captures the command bus falls back to — leave out the contact fields and the target name, so
  the changes derived from them hold neither,
- the request events — `bookings.booking.requested`, `.confirmed`, `.declined`, `.expired` — and
  the staff notifications (section 12) carry identifiers, the service and the window, not the name
  or the contact; reservation and target events carry the target's id, not its name (section 12),
- provisional targets are not indexed for search (7.7).

The e-mails sent to the customer leave the platform and are outside this clearing.

### Payment

With payment on, confirming a request creates a payment link in `checkout` for the gross total of
the reservation (section 16) and sends it to the customer. A reservation whose total is incomplete —
a line with no price, or no line at all — cannot be confirmed with payment: the confirm is refused
with 422 `price_incomplete`. A completed transaction marks the reservation paid, unless it came
through a superseded link or its amount or currency differs from the reservation's gross total at
that moment; then staff see the difference and decide. A paid reservation cannot be set back to awaiting. Refunds and extra charges are
not part of this module — they stay in `checkout` and the payment gateways.

### Not in phase 4

Cancelling or moving a reservation by the customer from a link in the e-mail, several services in
one request, reminders by SMS. The page and the confirmation state leave room for them.

## 20. Extension points

Every phase.

The module is meant to be the base for booking products built for one business: a clinic, a hotel,
a rental company, a construction dispatcher. They must be able to change what the module shows and
decides without forking it. So the module declares its extension points in `extension-points.ts`,
the way core modules do, and each one appears in the generated catalog of extension points.

Each phase adds the points of its own screens. Each point has a test on the real component, not
only on the registry.

### Data

- **custom fields** on reservations, targets, subjects, services and pages,
- **response enrichers** on the reservation, the timeline read and the free slots read — the factory
  applies them to its own routes, and the hand-written reads apply them themselves — so a product
  can add its fields to what the screens get,
- **events** for every write (section 12), with browser delivery for reservation changes.

### Writes

- **mutation guards and interceptors** on every hand-written route — place, unplace, move, resize,
  change status, save, apply changes, confirm, the public request — not only on the factory routes,
- **product rules on writes** go through the seams the platform already has, not a new one. Command
  interceptors cover every command of the module by themselves. Mutation guards and the synchronous
  "before" lifecycle events run by themselves only on factory routes; the reservation actions —
  place, move, resize, unplace, status, the form's save, Save of the edit mode — are hand-written, so the module's
  shared write path calls the guards and runs the "before" events itself, with the same payload a
  factory route would give. The events are `bookings.booking.creating`, `.updating` and the like,
  where a subscriber can veto with a status and a message. This is where a clinic adds "a child
  patient needs a guardian" — a check on the reservation itself, not on when a subject is busy.
  Busy time — an external calendar, a maintenance plan — is an occupancy source of the
  availability service instead (below), so free slots and the automatic pick see it too (section
  17). A product rule that blocks is a business rule, so it blocks in every mode. All three run
  before the module's transaction and hold none of its locks, so a slow product check never holds a
  subject's lock. A product rule that must see the final state inside the transaction uses the
  command context's transactional pre-write hook (`beforeTransactionalWrite` on
  `CommandRuntimeContext`, on `main` since the configurable calendar event types, #6688);
  the module's commands call it the way the calendar's commands do, and the module does not invent
  its own.

### Availability

"Is this subject busy in this range, and why" has one answer. Free slots, the automatic pick, every
write that changes occupancy (section 9), the conflict read, the timeline read, the scan and the
planner subscriber all build it the same way; none of them keeps its own copy of the rules
(section 17):

```
the module's own reservations      overlap, with buffers (18)      always counted, cannot be removed
+ the occupancy sources            unavailability, working hours,  asked through the availability
                                   a product's own                 service, a set that can be replaced
```

The module counts its own reservations itself, on every path, before it asks any source. They are
not a source: the overlap under `reject` and the locks stand on them (section 9), so no
replacement of the service can drop them. Everything else comes from the availability service.
The occupancy service (section 12) answers a narrower question — which reservations a subject has.

**Occupancy sources.** The availability service is a set of sources. Each one answers, for a list
of subjects and a range, which intervals are not free, in bulk, with no paging:

```
id          stable and public: 'unavailability', 'working_hours', or a product's own
kind        the conflict kind every interval of the source gives, with its label
severity    warning or blocking, the source's default; the organization can change it (7.5)
intervals   per subject: a list of { from, to, label, booking id }, or "unknown" when the
            source cannot tell; booking id is set only on an interval that mirrors one
            reservation of this module, with that reservation's own window
```

The question carries the scope, the subjects and the range, the entity manager to read with, a
query engine bound to that entity manager, the occupancy service bound to it too, and `resolve` for any other service of the request
container. A source answers per subject and time only; a rule that depends on the target or the
reservation's fields is a write check (Writes, above).

A write asks after it has flushed its change inside the transaction, so the occupancy service
already returns the changed reservations at their new windows. A compound Save applies its changes
in the order sent (section 11); each runs in its own savepoint, is checked against the state the
earlier accepted ones leave, and is released when accepted or rolled back to when refused. Built in:

```
source            what it returns                                kind                    severity
unavailability    windows from the provider plugins (6)          unavailability          by mode (9)
working_hours     phase 2: time outside the subject's hours      outside_working_hours   warning (9)
```

The built-in `unavailability` source sets no label on its intervals in phase 1: the only label a
planner window has is its reason, and phase 1 returns none (section 5); the screen shows
"Unavailable". The reason of this module's own form, if the maintainer accepts how it is kept
(section 21), is added by the timeline read, not by the source.

The built-in kinds keep the rules of section 9; their severity is not a setting. An organization
can switch any source of the set off for itself, built-in or not (below). Switching the built-in
`unavailability` source off means unavailability is not checked at all: no window counts and no
write is refused or warned for one, under any mode and for every subject;
the settings screen says so next to the switch (section 25). A product adds
its own sources the same way: the `customers` calendar's meetings, busy time mirrored from an
external calendar, a person's hours in another system, a machine's maintenance plan.

Rules that count reservations — "at most six visits a day" — are not sources: the day they close
is busy for the seventh reservation only, not for the six that fill it, and an interval cannot say
that. They are left for later as an additive, optional field of the interval (section 4,
capacity). Until then a product enforces such a limit as a write check, at the known cost that a
slot can be shown and then refused.

**What a severity does.** The reads treat every interval as busy, whatever its severity: the slot is
hidden and the automatic pick skips the subject. The write applies it. A `blocking` interval refuses,
in every mode, any write on the list of section 9 (Writes that change occupancy) that adds
occupancy onto it — a target change that shifts the window and an undo that reopens a cancel
included — and only for the time that write adds. The added time is counted per subject: the
subject's new window minus what it occupied in this reservation before the write. A closed,
cancelled or unplaced reservation occupies nothing, so a reopen, the undo of a cancel and a place
add the whole window, and so does a joining subject. A write that closes, cancels, unplaces or only frees time is never refused by a
product source, so a reservation that busy time landed on later can always be repaired. A
product source's `warning` interval warns, and under `confirm` it needs a confirmation (section 9)
— but, like a `blocking` one and like an unavailability window under `reject`, only for the added
time, so a repair is never stricter under a warning than under a block. The same holds for an
`unknown` answer. Under
`confirm` the intervals of a product source are compared by kind, subject, source and their number,
not by their exact window, so a mirror that shifts by a minute does not ask for a second
confirmation, and a second meeting in the same window does.

**When a source cannot tell.** For a product source, an `unknown` answer hides the subject from the
public page and from the automatic pick — a pool whose every member is `unknown` fails the pick
with `pool_exhausted`, and staff pick by hand — and a public request counts it as busy (section 19). A
public request rechecks with the read rule, so for it a `warning` interval is busy too. In the staff's free slots such a subject is not free: a
start only it could fill is returned marked `unknown`, and the user picks it by hand. Its row on the
timeline is marked. A write by staff passes with a warning that names the source, and under
`confirm` that warning is on the list to confirm. This holds for a `blocking` source too: an
integration that is down must not stop an organization from booking, and the reservation it would
have refused shows as a conflict once the source answers again. The built-in `unavailability`
answering `unknown` keeps the rule of section 9 instead: the row is marked; under `reject` a write
that adds time for the subject is refused with 503 `unavailability_unknown`, and under `advisory`
it passes with the `unknown` conflict; the automatic pick skips the subject, as for a product
source.

**When a source fails.** The engine clips intervals to the range and drops an interval whose end
is not after its start and one for a subject not asked about. A
source that throws answers `unknown` for every subject asked, and the error is logged with its id.

**Inside the write.** The sources run in the write transaction, under the subject and target locks,
with the transaction's entity manager — never the container's, which would wait for a second
connection while the first holds the locks. A source that reads through the query engine uses
the engine of the question, which the write path — server code — built on that entity manager for
the same reason; the built-in `unavailability` source reads planner's rules and the schedule of a
subject with it (section 5), and so imports no engine itself. A source that reads this module's reservations does so
through the occupancy service, which takes the caller's entity manager (section 12) and, after the
flush, already returns the changed reservations at their new windows. Such a count is stable
for the locked subjects and target only; a limit across the whole organization — fifty visits a day
in the clinic — can be passed by two parallel writes for different doctors. A source that reads
another module's data gets no promise at all: a busy interval written there a moment later is not
seen by this write, and the next conflict read shows it. Because a source runs under the locks, it
reads only from the database, in bulk, and calls no external API. An undo that restores dates is a
write like any other: it asks the sources with the restored windows, and a `blocking` interval
refuses it (section 12).

**Its own intervals.** The engine drops every source interval that carries a booking id, without
looking the id up; a source sets it only on an interval that mirrors a reservation of this module,
and the module's own table is the truth about its reservations. So a reservation mirrored to an external calendar never
conflicts with its own copy, also in the moment after a cancel and before the mirror catches up.

**On the screen and in the scan.** The timeline read returns the intervals of every source in the
set, with their kind and severity, so the pure engine in the browser (section 9) shows the same
conflicts while a bar is dragged; the server still decides on save. A source left out of the set is
not asked anywhere: its intervals are neither shown nor counted, on any screen or in the scan. The
scan and the planner subscriber ask only the built-in sources of the set, so a product source costs
them nothing; when the set has no `unavailability`, the public page does not read planner and its
"planner unreadable gives no slots" rule (section 19) does not apply. The built-in kinds are
reported and notified as in section 9. A product source's intervals show on the
timeline and in the conflict read and are not reported by the scan; a product that wants to notify
does so from its own module.

**Picking strategies.** A strategy gets the free members of the pool in a stable order, the count
the requirement asks for, the pool's pointer and the question's entity manager. It returns that many
distinct members from the list it was given and the new pointer; the module checks both and moves
the pointer in the same transaction (section 17). A strategy that needs more — "least booked this
week" — reads it through the occupancy service. A service requirement names its strategy;
`round_robin` is the default and is always registered. A requirement naming a strategy that is not
registered, or a strategy that throws, returns a member outside the list or too few, fails the
write with 422 `strategy_failed` and the requirement named, and the pointer does not move.

**How to extend and override it.**

```
what                          how                                          who
add a source                  registerBookingsOccupancySource(source)      a module, from its di.ts
add a strategy                registerBookingsPickingStrategy(strategy)    a module, from its di.ts
switch one source off, or     the organization's settings (7.5) — no code  an administrator, per
change its severity                                                         organization
switch one provider off       the organization's settings (7.5) — no code  an administrator, per
                                                                            organization
drop sources for every        the factory's `disabledSourceIds` option      an application that
organization                                                                builds the service
replace a source, or change   replace the DI key `bookingsAvailabilityService`  an application, in
the whole set                 with a service built from its own list            src/di.ts or modules.ts
                                                                                (modules.ts wins)
fixed                         the module's own reservations, round_robin   nobody
```

**Turning one source off needs no replacement of the service.** The review of 17 December 2026
asked for this (decision 12 of section 21): an application or a tenant must be able to disable
single sources and providers by id "without adding a new `packages/shared` override domain and
without forcing apps to replace the entire `bookingsAvailabilityService` via `overrides.di` just to
turn one source off". So there are two switches, and neither is a new override domain:

- *per organization, in the settings.* Each source of the set has an "in use" switch next to its
  severity (7.5), and each registered provider has one too (section 6). The engine filters the set
  by the organization's settings before it asks anything, on every path — the timeline, a write,
  the conflict read, the scan, a public page — so a source that is switched off costs nothing and
  shows nothing there, exactly like a source the application left out. The settings are read with
  the write's entity manager inside a write, like the conflict policy;
- *for the whole application, in the factory.* `createBookingsAvailabilityService({ sources,
  disabledSourceIds })` drops the named ids from the list. It is for an application that builds
  the service anyway; one that only wants a source off uses the settings.

Replacing the DI key stays what it was for: a different set, or a different service.

A module calls the register functions from its `di.ts`, which runs for every request container. A
second call with a known id is ignored silently, like `registerCatalogPricingResolver` — ids are
compared, not objects. A built-in id is ignored too, with one logged error per process; the call
never throws, so it cannot take down the rest of the module's `di.ts`. Two modules that each add a
source under their own ids do not erase each other.

Strategies are added, not replaced: an application that wants another rule registers its own
strategy under a new id and names it in its service requirements, and `round_robin` stays as the
default for the rest. Replacing a strategy under an existing id would change the picks of every
pool that names it, without the pool's author knowing.

The DI key holds a `BookingsAvailabilityService`: it answers the question and exposes the list of
its sources. The exported factory builds one from a list: `createBookingsAvailabilityService({
sources, disabledSourceIds })`, the second option optional; `listBookingsOccupancySources()` returns the built-in sources and the registered ones.
The module registers its own default as a scoped factory, so the list is read after every module's
`di.ts` has run. A hand-written replacement must answer the question and list its sources. The
overlap, the dropping of mirrors and the severities stay in the engine, so a replacement cannot
bypass them. When the service itself throws, the engine asks directly only the built-in sources the
service lists — none when listing fails too — treats its product sources as `unknown` and logs the
key, so a source the application removed never comes back.
Removing a source means building the service from a list without it. The import path is that of the
module's own package, `@open-mercato/bookings` (section 14). `lib/availability` is safe for the browser — the
factory and the list import no ORM or server-only code, and a source gets its entity manager and
its query engine from the question — because `modules.ts` is also loaded in the browser. An application whose sources
need server-only code builds the set in `src/di.ts` instead. The example is the application's
`src/modules.ts`, where `ModuleEntry` is declared; it removes `working_hours`, which exists from
phase 2:

```ts
import { asFunction } from 'awilix'
import type { DiBindingOverrideDefinition } from '@open-mercato/shared/modules/overrides'
import {
  createBookingsAvailabilityService,
  listBookingsOccupancySources,
} from '@open-mercato/bookings/modules/bookings/lib/availability'

export const enabledModules: ModuleEntry[] = [
  {
    id: 'bookings',
    from: '@open-mercato/bookings',
    overrides: {
      di: {
        bookingsAvailabilityService: {
          register(container, key) {
            container.register({
              [key]: asFunction(() =>
                createBookingsAvailabilityService({
                  sources: listBookingsOccupancySources().filter((source) => source.id !== 'working_hours'),
                }),
              ).scoped(),
            })
          },
        } satisfies DiBindingOverrideDefinition,
      },
    },
  },
]
```

The rules of the key:

- do not set the key to `null`: the platform unregisters it — the request container's unregister
  re-registers the key as `undefined` — and every read and write that needs the service fails with
  an internal error naming the key. To drop every product
  source, build the service from an empty list,
- the container is built per request, so this scoped registration is built per request too; the
  service keeps no state between requests, and the round-robin pointer lives in its table (17).

Precedence is the platform's: the module's own registration, then each later module's `di.ts` in
the order of `modules.ts`, then the application's `src/di.ts`, then `overrides.di` in `modules.ts`,
then a programmatic override. The last one wins.

Public and stable from the release that ships each (section 23): from phase 1 the DI key, the
factory, the list function, `registerBookingsOccupancySource`, the source type, the id
`unavailability`, and the id `working_hours` reserved — its source ships in phase 2; from phase 3 `registerBookingsPickingStrategy`, the strategy
type and `round_robin`. An organization that does not want a source switches it off in its
settings; the application does not have to build another set for that.

### An external calendar, without changing this module

A standalone module — Google Calendar, say — needs no change in `bookings`. Each thing it must do
maps to a mechanism above:

```
link a person to a calendar    its own table: subject id (provider and external id, section 6) →
                               the user or staff member and their calendar account; the account's
                               tokens in the platform's per-user integration credentials
read busy time                 its own sync mirrors busy time into its own table — never a call to
                               the calendar inside a write
count it                       registerBookingsOccupancySource over that table; severity
                               `warning` by default, `blocking` when the organization sets it (7.5)
write the reservation out      persistent subscribers on every event of a reservation's life:
                               bookings.booking.created, .placed, .unplaced, .moved, .resized,
                               .updated, .cancelled, .deleted, and in phase 4 .requested,
                               .confirmed, .declined, .expired; the subscriber reads the
                               reservation by id and creates, moves or removes the external
                               event. A status change other than cancel — completed, no-show,
                               reopen — rides .updated with the status (12). A compound Save emits
                               .moved or .resized per applied change; the undo of a create emits .deleted, any other undo
                               .updated with the restored state (12)
```

The hard cases:

- **its own copy** — the external event carries the booking id, the mirror stores it, and the engine
  drops it (above), so editing a reservation never conflicts with its own event,
- **no personal data out** — the external event carries the time and a link back, not the target's
  name, so a patient's name (7.4) does not leave the platform through it and a renamed target needs
  no resync,
- **retries and duplicates** — the external event is keyed by booking id in the platform's external
  id mappings. The calendar module stores what it last wrote — window, participants, status — and
  skips a reservation that still matches it; comparing the content, not `updatedAt`, also catches an
  undo that restores an older state. A failed call is retried by the queue; a retry or a duplicate
  event does nothing,
- **the calendar is down** — the mirror stops refreshing. The source answers `unknown` for a subject
  whose mirror is older than the module's own limit, which hides it from the public page and lets
  staff book with a warning (above),
- **the slot is taken in between** — busy time can land in the external calendar after the write
  checked the mirror, or the calendar can refuse the event. The reservation stands: this module is
  the truth about it, and it never moves a reservation on its own. The calendar module records the
  clash, and the next conflict read shows it once the mirror has it; notifying is the calendar
  module's job.

### Domain registries

- **providers** of subjects (section 6),
- **occupancy sources** of the availability service (above),
- **picking strategies** for pools (section 17, and Availability above),
- **conflict kinds**: a product source declares its kind and label with the source; there is no
  separate register (Availability above).

### Screens

- **forms** — reservation, target, subject, service section, settings, page — as form extension
  hosts: a product adds fields and sections,
- **tables** — reservations, unplaced reservations, targets, subjects, services, pages — as table
  extension hosts: columns, row actions, bulk actions, filters,
- **injection spots** on the timeline toolbar, the timeline row header, the calendar view's toolbar
  (phase 2), the reservation card and each step of the public page,
- **component replacement** for the reservation bar, the reservation card, the subject row header and
  the steps of the public page. A product replaces how a visit looks without touching how it is
  stored.

"Visit", "stay", "rental" or "job" is therefore not a type in the module. It is a product's
configuration of the same reservation: its services, its custom fields, its validators and its
replaced components.

## 21. What changed and what we do not know yet

### Changes in version 4.7

On 21 December 2026 the product owner answered the points version 4.6 left open with the owners
(P14–P18 under "Product decisions of 21 December 2026" below). This version applies them:

- **Crews leave phase 1 and the MVP**: no `staff_teams` provider and no "Team" kind in phase 1;
  the provider contract and a subject's kind stay open for crews later, a roadmap note with P12
  (3, 4, 5, 6, 7.3, 13, 21, 22, 23, 25).
- **The day-of-window limit** is stated as twelve hours from the zone of the server that wrote the
  entry, and under `reject` a shifted block can refuse a write on the neighbouring day (8, 13, 25).
- **The `kind` column of targets** is approved; phase 4's provisional target is a point for phase 4
  (7.4, 19).
- **Unreadable windows refuse under `reject`**, with 503 `unavailability_unknown`, as the visit
  example does; under `advisory` the write passes with a conflict marked `unknown` (5, 9, 12, 13,
  14, 19, 20, 25).
- **Window access confirmed**: `planner.view` and the registry's view feature next to
  `bookings.view` (5).

### Changes in version 4.6

On 18 December 2026 the proposal's owners decided the product questions version 4.5 left open
(P1–P13 under "Product decisions of 18 December 2026" below). This version applies them:

- **Unavailability refuses under `reject`** for the time a write adds, as the approved prototype
  shows; under `advisory` it warns. Repairs pass, and a window written in planner is reported, never
  refused (9, 10, 12, 13, 20, 25).
- **Planner's windows only with window access**: `planner.view` and the registry's view feature
  (`staff.view`, `resources.view`) next to `bookings.view` — the pair the visit example checks.
  Unlike the example, every write is still checked against every window, and a user without
  access learns of a collision only that it exists, never its dates (5, 10, 12, 13, 25, 26).
- **A window reads "Unavailable".** The reason picked in this module's own form is to be shown;
  how it is kept is the second question to the maintainer (10, 20, 21).
- **A person in a reservation is a customer**: a person target is linked to a person in
  `customers`; the risk on unlinked targets narrows to a person typed as a target of kind `other`
  (Low) (4, 7.4, 12, 13, 14, 19, 25).
- **"Removed person"** replaces an erased name (14).
- **Two preparation pull requests**, 1a and 1b (22, 23).
- **Closed**: the first delivery is phase 1; the eleven-hour limit is documented; a crew's
  unavailability is a roadmap note; the switches stay on the settings screen; design points go to
  design in the pull request.
- **Rebased onto `4139028d1f`, after #13068.** #13068 made planner's merge expand a one-off rule to
  its stored start and duration and honour its excluded dates; `staff` already reaches its
  one-off rules through that merge. So the change of values version 4.5 attributed to pull request
  1b is on `main` already, and 1b becomes a refactor with no change of values we know of: its
  reason is one calculation of unavailability, and `staff` no longer relying on an internal
  behaviour of planner's availability function. Section 5's comparison with `staff` is re-read on
  `4139028d1f`, with one effect that stays in `staff` (a one-off rule drops that day's working
  hours); the risk of section 25 on the `staff` calendar is rewritten and lowered from Medium to
  Low; 13, 21, 22, 23 and 26 follow.
- **Still open with the owners** (21): crews in phase 1, the two discrepancies of P11, the `kind`
  column of targets (now with phase 4's provisional target), and no refusal when the windows cannot
  be read (now with the precedent on `main`, which refuses).
- **After the independent audit of 18 December 2026** (third pass of the pre-implementation
  analysis, verdict no-go until fixed), the same version is corrected:
  - the visit example checks `planner.view` with the registry's view feature, not `bookings.view`,
    and refuses an actor without them; window access now adds the registry's feature, and the
    two deliberate differences from the example are written out (5, 10, 12, 21, 26);
  - section 8 no longer describes planner's one-off branch from before #13068 (8);
  - the function's contract: zone resolved inside as `respectTimezone: true` does, with UTC as the
    fallback; one-off defined as `FREQ=DAILY;COUNT=1`; planner's parser and exclusion helper
    exported by 1a and reused, not copied; four more cases in the tests of 1a and 1b (5, 13, 22,
    23);
  - a collision with a window carries no dates for a user without window access, in bars, the
    conflict read, the write's answer and the 409; its notification goes only to holders of window
    access (12, 13, 25, 26);
  - a write whose windows cannot be read carries a conflict marked `unknown`; the settings screen
    warns next to the provider and source switches; a risk of section 25 for those switches (6, 9,
    13, 20, 25);
  - with participants of different categories the stricter mode applies to every conflict of the
    reservation, and the tests say so for a window (9, 13);
  - targets: the risk on a person typed as `other` is kept as Low; a person deleted in `customers`
    leaves the target unbookable; the leftovers of sections 5 and 7.4 are corrected (5, 7.4, 12,
    13, 25);
  - the label question (P3) states the server's checks, the clean-up, the class and the evidence
    on `main` (10, 21, 23);
  - consistency: two preparation pull requests everywhere, the "applied in" column of P3 and P11,
    four open points everywhere, P11 checked against #13068 (21, 26).

### Changes in version 4.5

Version 4.5 applies the maintainer's review of the update of 17 December 2026 (pkarw, review of
#12970). The blocks below it describe earlier versions as they were written and are history: where
they speak of a read method in `planner` or a directory service in `staff`, this block and
sections 5 and 6 replace them.

**Planner gets a pure function, not a method.** `expandUnavailabilityWindows` in `planner/lib/`;
the availability service stays without database access; the callers load planner's rules through
the query engine, also inside a write that holds locks — checked against the code (5, 13, 22, 23).

**No reason of an unavailability window in phase 1.** Dates only, for every user (5, 10, 12, 13).

**`staff` is read through the query engine.** No directory service, nothing added to `staff`, no
dependency on #4350; the plugins check the module and `staff.view`, and build card links
themselves (5, 6, 15, 16, 17, 22, 23, 25).

**One calculation of a person's unavailability.** `staff` moves its one-off expansion to planner's
function in a preparation pull request, with the change on its route written out (5, 13, 22, 23,
25). One question about it goes back to the maintainer (below).

**Sources and providers can be switched off one by one.** Per organization in the settings, and
with an option of the factory; no new override domain. The built-in plugins use the same public
provider contract as any other (6, 7.5, 12, 13, 20).

**Privacy, retention and data exit.** `privacy.ts` with two data classes, a handler that exports
and anonymizes, a retention policy on each class and an operational retention schedule for
idempotency keys; `data-exit.ts` with its test; the entry in the outbound-packages list. Phase 4's
retention text is aligned with the platform's retention contracts (5, 14, 19, 22, 23).

### Changes in version 4.2

Answering the review of 21 October on this pull request, which asks the module to be a base that
other booking systems extend without changing it.

**Availability you can replace (point 2).** "Is this subject busy" has one answer, built the same
way by free slots, the automatic pick, every write under the locks, the conflict read, the timeline
and the scan. The module counts its own reservations itself; everything else comes from occupancy
sources of an availability service. A module adds a source; an application replaces or removes
sources by replacing the service through `overrides.di` in `modules.ts`, with the platform's
precedence, an example and tests for reads and writes. A source is `warning` or `blocking`; the
organization chooses for each product source. A `blocking` interval refuses in every mode, only the
writes that add time onto it. Picking strategies are added the same way (9, 12, 13, 17, 20, 23, 25).

**An external calendar without changing the module (point 5).** Section 20 walks through a Google
Calendar module built only on public contracts: per-person accounts in its own table, busy time
mirrored into its own table and counted as an occupancy source, reservation events written out by
persistent subscribers, its own copy dropped by booking id, retries keyed by booking id, `unknown`
when the calendar is down, and what happens when a slot is taken in between (12, 20, 25).

**Several services in one reservation (point 1).** A reservation holds zero or more service lines
that run one after another in its window. Durations and prices add up; requirements merge, so one
dentist serves both lines. Removing a line shortens the visit and drops the people only it needed
(4, 7, 12, 13, 16, 22).

**Services defined in code (point 4).** `defineBookableService` and `seedBookableServices` let a
product module ship its services and seed them from `seedDefaults`, through the module's commands,
idempotently by a definition key, with a checksum of what it writes. An administrator's change wins
over later seeds; an application turns a module's seed off through `modules.ts`. Roles are found
by name through a third read-only method of the `staff` directory service (4, 6, 7, 13, 16, 22, 23).

**The calendar view and the timeline library (point 3).** The calendar view of phase 2 is built on
the shared `ui` schedule view, which `planner` already uses; the zone and the drag it gains serve
every caller. The `customers` calendar was checked as a base and why it is not used is written down.
The timeline stays on `vis-timeline`, already proven in a client project on Open Mercato; a
comparison with four alternatives — licence, releases, React and design system, dragging and
resizing, time zones, new dependencies, performance — is in section 11 (11, 20, 23).

**Left for later, on purpose.** Rules that count reservations, such as a daily limit, and booking a
participant only for its own line's part of a visit (16, 20).

### Changes in version 4.1

Answering the review of 8 October on this pull request.

**Personal data of page requests.** A soft-deleted provisional target no longer keeps the
customer's name; the contact fields of the request are the only copy. Clearing them after the
retention runs as a delayed job on `bookings-requests`, so it no longer depends on the optional
scheduler. Audit entries, staff notifications and events of a request carry identifiers only;
reservation and target events carry the target's id, not its name (5, 12, 13, 19, 22, 25).

**Idempotency keys.** Expiry is checked on lookup; deletion runs on insert and on the hourly tick.
Without the scheduler the last keys of an inactive organization stay as inert rows with no personal
data, and the document no longer promises otherwise (4, 5, 7.6).

### Changes in version 4

Answering the core maintainers' comment of 2 October: the module should live in core, cover the
whole booking domain and be extensible, with phases chosen to fit a first delivery. Compared with
version 3.2 (the version under review in PR #33), heaviest first.

**Where it lives.** In the core repository, as its own package `@open-mercato/bookings`, following
the core modularization specification; version 4.3 proposed a module in `packages/core` (14). The read method in `planner` ships with
phase 1, so the peer dependency, the startup check and the copied guard tests of version 3 are gone
(5, 14).

**Scope.** The whole module, in four phases, with user stories and acceptance criteria (4).
Phase 1 is version 3's scope plus the customer link, the idempotency key and extension points;
phases 2–4 add hours and calendar views, services and pools, and public booking pages (16–19).

**Dependencies.** Only `resources` and `planner` are required. `staff` is optional and leaving
core, so it is a soft dependency: people and crews are read through two new read-only methods
`staff` registers, under a local contract type and an import-boundary test; a third built-in plugin
covers `staff` teams. `scheduler` is soft too (5, 6).

**Time zones.** Three zones — the organization's, the target's, the subject's. On the day scale
dates are compared, not instants. The day of an all-day window is recognised from its anchor, the
rule's declared zone first; planner's zone semantics are in flight (#5862, #5868) and named as a
dependency (8, 21).

**Data model.** New tables: subject categories, holidays, policy exceptions, idempotency keys,
reported conflicts, scan state. A target carries a customer link, a colour and a zone; a subject a
kind and a zone. `jsonb` only for two write-once proof snapshots. Indexes per query and a search
configuration (7).

**Settings.** The organization's zone has no default; until it is set, writes and the timeline
answer 409. Settings save section by section. Why a table and not module configuration (7.5).

**Conflicts.** A third mode, `confirm`. Every write that changes occupancy locks its target and
subjects, in every mode, and computes conflicts under the lock. Reported conflicts are recorded,
so writes, the planner subscriber and the hourly scan — per target zone, one run per organization
at a time — report each conflict once (9). Notifications stay inside the organization, past the
platform's 200-candidate cap through an additive change to `notifications` (12, 23).

**Reservations.** No user delete — cancel is the way out; unplace; closed reservations are
read-only; the form saves with one command, the edit mode of the timeline with one compound
command; undo's platform preconditions; a start on a free day is flagged; limits (7.1, 11, 12).

**Subjects.** Taken out of use, never removed; listing a registry's candidates needs its view
feature; names refreshed from the registries' events (6, 7.3).

**API and events.** Phase 1 routes, the conflict object, error codes and command ids; the full
event list, where only `bookings.booking.changed` — names-free — is marked for the browser (12).

**One store of occupancy.** The calendar's visit example in an open platform pull request is named
as a second engine; the proposal is that `bookings` is the single store (1, 21).

**New sections**: implementation plan (22), migration and backward compatibility (23), frontend
architecture contract (24), risks and impact review (25), final compliance report (26). New
production dependencies for approval: the `vis-timeline` tree and `@date-fns/tz` (8, 11, 26).

### Changes in version 3

Heaviest first. Two of them are superseded by version 4 and marked so.

**People are a full subject.** The previous version cut them from the scope, arguing that the
platform has no registry of people. There is one — the HR module. When adding a subject, there is
a choice: person or non-person, and it decides where the record lands and which form the user
sees.

**The module keeps its own list of subjects.** A new section describes how a subject gets into
the module from any registry, what a provider must be able to do, and what happens when its
module is disabled. The previous version had a column for this but no mechanism. Providers
register through a plugin registry of the module, not through a key in the dependency container.

**A reservation can take several things at once.** The subject moved from a column to a separate
participants table. The model, the engine and the API take a list from the first version; only
the screen writes one, so the second participant is a screen change and nothing released has
to move.

**A conflict can be rejected.** The behaviour is a setting: advisory or reject, advisory by
default. The mode has a default for the organization and exceptions for chosen subject
categories; with several participants the stricter one applies. Rejection applies only to
overlapping reservations and to a `blocking` product source (section 20); a conflict with
unavailability always only warns.

**Conflict detection moved from the background to the response of a reservation write.** Under
advisory it is computed after the commit, under reject the overlap check runs before the commit,
in the transaction. *Superseded in version 4: every mode computes in the transaction, under the
locks (section 9).* A window write is handled by a separate conflict read called from the screen,
and by the scan.

**The daily scan is the source of truth for unavailability changes.** Rule-change events, where
planner sends them, only speed things up. The document does not claim which write paths send
them.

**The target is a permanent entity.** No dates, picked only from a list, no free typing. Address is
no longer a core field.

**We add a read method for unavailability windows to planner.** The previous version promised
that the module works on an untouched planner — that sentence is gone, because the mechanism it
relied on does not exist. The caller passes the subject's schedule; planner decides the precedence
between own rules and the schedule and expands one-off rules. The shape of the method is a
proposal to agree with the planner maintainers.

**We take unavailability windows as ready instants** and do not convert them through the zone
stored on the rule — the platform does not use it either. On the day scale the day of an all-day
window is read from its middle in the company's zone, because planner's write paths anchor the
window's midnight differently; a window with real hours blocks every day it touches. Numeric
examples in section 8.

**The model is pinned down:** half-open intervals, touching ones do not conflict; duration is the
input and the end is computed; half a day extends the end by a full day and conflicts count whole
days; a closed matrix of status transitions; the warning counter stops at zero; bringing a closed
reservation back to open recomputes conflicts; changing settings does not recompute stored
reservations.

**Table names got the module prefix**, and constraints on two columns are declared on the entity
instead of added in the migration.

**Settings follow the platform's pattern: defaults in memory, a row on first save or on tenant
setup.** The scan has one system-level scheduler entry with a fixed identifier and keeps a
per-organization watermark of the last processed local date. No per-organization setup step.

**The built-in plugins read their registries through the query engine**, with the index delay
accepted for schedule assignments and stated; they write through the command bus. The package
registers both plugins itself.

**The reject-mode check is a phase inside the write command's own transaction**, not an
interceptor.

**The reason for our own timeline was replaced with the real one**: no rows per subject, no
dragging and resizing of existing bars, and counting days in the browser's zone. The library
choice is declared openly, with the alternative we checked.

**Our own overlap detection now, a shared core in `shared` as a separate change.** The `customers`
functions were checked one by one; the shared part is about twenty lines.

**The module is official, not core** — with a commitment to bring into our package the guard
tests that stop at the core repository. *Superseded in version 4: the module lives in core.*

**The core version requirement is a peer dependency plus a startup check.** Release order: core
first, then the module. *Superseded in version 4: the method ships with the module.*

**The module creates no subjects of type "rule set".** Every subject of ours is a person or a
resource. Schedules stay on the read side: the method in planner gets the subject's schedule from
the caller and adds its rules by itself (section 5).

**Added:** the occupancy service contract with a one-year cap on the range, undo of commands, the
conflict read, the timeline filter by category, the unique index on participants, what happens
to a conflict notification after the clash is fixed, and the missing test rows. Translations
cover five languages.

### What we do not know yet

Re-read against `main` on 17 December 2026 — at `146e75f63f` and `965c32c6c5` for the update that
was sent for review, and at `2982fa536a` for this one (section 26). The list of version 4.3 mixed
three kinds of item: questions the repository has answered since, decisions that belong to the
maintainers, and questions only the proposal's owner can answer. They are separated here.

Two reviews frame it. The one that merged this document: "This review approves the Proposed
document for review/merging, not runtime implementation or the dependency/architecture choices
still gated in §21/§26" (pkarw,
[review of #8063](https://github.com/open-mercato/open-mercato/pull/8063#pullrequestreview-5671643634)).
And the one that answered those choices, on the update of 17 December: "Before we approve this
spec update and unblock Phase 1 implementation, please update the specification to implement the
following required architectural and GDPR/Data Exit changes" (pkarw,
[review of #12970](https://github.com/open-mercato/open-mercato/pull/12970#pullrequestreview-6392200699),
17 December 2026, changes requested). This version applies that review. The status of the document
stays `Proposed`; changing it is the maintainers' action.

#### Answered by the repository since version 4.3

| Earlier question | Answer | Evidence on `main` |
|---|---|---|
| Is `@date-fns/tz` accepted, or should the module use `date-fns-tz`? | `@date-fns/tz` — it is already a production dependency | `packages/core/package.json`, `packages/ui/package.json` (`^1.4.1`), since #9453 |
| Are the mockups accepted by design before implementation? | Yes, for phase 1 only | zielivia approved #11480: "**What this approval covers.** Phase 1, as the 25 November round." and "I am not approving the phase 2 screens" ([review](https://github.com/open-mercato/open-mercato/pull/11480#pullrequestreview-6329985386)) |
| Planner's write-side zone anchor, "open PR #5868" | #5868 was closed unmerged; its successor #8110 is merged, and planner's editors anchor in the declared zone. Older rows are not re-anchored (decision 4 below) | `planner/commands/availability-date-specific.ts`, `planner/lib/availabilityTimezone.ts`, `upgrade-notes/versions/0.8.0-to-0.9.0.md` |
| Must `notifications` change so that more than 200 holders are reached? | No — it already authorizes candidates in batches, and restricts to the organization when the call carries one | `notifications/lib/notificationService.ts` (`FEATURE_AUTHORIZATION_BATCH_SIZE`), since #12212 |
| Must `customers` declare `detail:customers.person:tabs`? | No — it is declared and rendered | `customers/extension-points.ts`, `customers/backend/customers/people-v2/[id]/page.tsx`, since #8269 |
| Must the editable-entities guard and the record-locks audit be extended beyond `packages/core`? | No — both already reach other packages; the module adds map entries only | `packages/core/src/__tests__/support/moduleSourceDirs.ts`, `optimistic-lock-editable-entities.test.ts`, `record-locks-coverage.test.ts` |
| Does a new module need entries in the inventories of `packages/enterprise`? | No. Since #12643 each module declares its own `privacy.ts` and `data-exit.ts`, and the Enterprise runtimes read them; column names still have to stay on the enterprise secrets lists, and every table has `tenant_id` (sections 14 and 22, step 2) | `packages/shared/src/modules/privacy.ts`, `packages/shared/src/modules/data-exit.ts`, `packages/enterprise/src/modules/privacy/__tests__/tenant-purge-inventory.test.ts`, `packages/core/src/__tests__/gdpr-enterprise-inert.test.ts` |
| Does the planner availability service have production callers? | Yes — `staff`, since #10386. The service is not touched; `staff` moves its expansion of unavailability rules, one-off and repeating, to the new function in pull request 1b (section 5) | `staff/api/availability/windows/route.ts`, `staff/lib/availabilityWindows.ts` |
| Can planner's rules be read through the query engine inside a write that holds advisory locks? | Yes — an engine built on the transaction's entity manager reads in that transaction, and the visit example already does it (section 5) | `packages/shared/src/lib/query/types.ts`, `engine.ts`, `__tests__/engine.trx.test.ts`; `apps/mercato/src/modules/example/lib/visitBookingSerialization.ts`, `visitAvailability.ts` |
| Does the platform have a retention setting for personal data? | Yes, since #12643: `retentionSetting`, `retentionPolicy`, `operationalRetention` and `tenantPurge` in a module's `privacy.ts` (sections 14, 19) | `packages/shared/src/modules/privacy.ts`, `packages/shared/src/lib/retention/schedule.ts` |

#### Answered by the maintainer's review of 17 December 2026

The update of 17 December put sixteen decisions to the maintainers. The review of #12970 (pkarw,
linked above) answered thirteen of them. Each row gives the answer in the reviewer's words and
where this document now carries it. The numbers are those of the update, so the review can be read
next to this table.

| # | Decision | Answer of the review | In this document |
|---|---|---|---|
| 1a | Shape of the planner read | "Prefer **Alternative** — export the pure unavailability expansion function in `planner/lib/` (using Decision 2's precedence)" | `expandUnavailabilityWindows`, a pure function; no method on the service (section 5) |
| 1b | Where planner's rules are read | "keep `PlannerAvailabilityService` pure/DB-free, letting providers load `planner:planner_availability_rule` via `QueryEngine`. Only keep DB-backed `getUnavailabilityWindows` if transactional reads under caller `em` advisory locks strictly cannot use `QueryEngine`" | checked against the code: they can, so the method is dropped; the loader reads through an engine built on the transaction's entity manager (section 5). `subjectType` is a `string`, as the review asked for the method |
| 1c | Who sees a window's reason | "**Alternative 2 (dates only, no `reason` in Phase 1).**" | no response of phase 1 carries a reason; the loader does not select it (sections 5, 12, 13) |
| 2 | Precedence between a subject's rules and its schedule's | "**Decision 2:** **Proposal**" | own unavailability always counts; the schedule's counts too unless the subject has an own availability rule (section 5) |
| 3 | Two calculations of a person's unavailability | "Prefer **Option B** in a small prep PR (move `staff/lib/availabilityWindows.ts` onto the shared pure expansion function so the platform keeps one unavailability calculation). If both must coexist temporarily (**Option A**), place the parity test in `packages/bookings` (or `planner`), **not** inside `packages/core/src/modules/staff/lib/__tests__`" | option B is the plan, with what it changes on the `staff` route written out (section 5); one point is put back to the maintainer below |
| 4 | Rules written before #8110 | "**Decision 4:** **Proposal**" | the function returns every rule as stored; nothing more is needed from #5862 (sections 5, 8) |
| 5 | The `staff` directory service | "**Drop from Phase 1**" — "Keep `staff` in `optionalRequires` and read via guarded `QueryEngine`; do not expand `staffMemberDirectory`" | the `staff` plugin reads `staff:staff_team_member` through the query engine behind a module check and `staff.view` (`staff:staff_team` only once crews come, P14); nothing is added to `staff`; phase 1 no longer depends on #4350 (section 6) |
| 6 | `vis-timeline` as a production dependency | "**Proposal**" — "Keep lazy single-file adapter + 170 KB provisional budget gate" | section 11 unchanged; step 9 still reports the built chunk against the budget |
| 7 | Module id and package name | "**Proposal**" ("confirm package id") | `bookings`, `packages/bookings`, `@open-mercato/bookings` |
| 8 | How the changes outside the module reach `main` | "**Proposal**" — "Land small `planner` prep PR first (Decision 8)" | two preparation pull requests, 1a and 1b, before the bookings one (P13; section 22) |
| 9 | CI configuration in the module skeleton | "**Proposal**" ("real-Postgres CI") | the three entries of step 2 (section 22) |
| 10 | A package depending on `@open-mercato/core` for `planner` and `resources` | "**Proposal**" ("modularization exception") | section 5 |
| 12 | Override domain for occupancy sources | "**Proposal** + per-source disable/filter option in `bookings`" — "No new `packages/shared` override domain" | no new domain; a per-organization switch for each source and each provider in the settings, and `disabledSourceIds` on the factory (sections 6, 7.5, 20) |
| 15 | The visit example | "**15: Option A**" — "do not touch `example` visits" | phase 1 does not touch the example; the consequence stays in section 25 |
| 16 | The open #11503 (`property_management`) | "**16: Proposal**" — do not "couple `#11503` in Phase 1" | two separate modules with separate tables (section 1) |

The review also asked for four things no decision covered, and this version adds them: the
built-in plugins go through the same public provider contract as third-party ones, the card link
included (section 6); `data-exit.ts` with its test; the privacy data classes, the
`bookingsPrivacyHandler` and the retention declarations; and the entry in the outbound-packages
list (sections 14, 22, 23).

What the answers to 15 and 16 leave standing, for the record:

- **15.** The example's guard lives in `apps/mercato/src/modules/example/lib/`
  (`visitAvailabilityGuard.ts`, `visitAvailability.ts`, `visitBookings.ts` and others) and is
  mirrored in `packages/create-app/template/src/modules/example/lib/`. It keeps its own clash check
  among calendar events. Until a follow-up owned by the maintainers of `example` connects the two,
  a visit and a reservation of the same doctor do not see each other (section 25).
- **16.** #11503 adds its own bookings and availability for property units inside
  `packages/core/src/modules/property_management`. The two stay separate; neither engine sees the
  other's bookings, which is harmless while they reserve different things and is a double-booking
  risk if a property unit is ever also registered as a subject here (section 25). The two changes
  meet in the same files, so whichever merges second rebases: `apps/mercato/src/modules.ts`, the
  template's `modules.ts`, `scripts/template-sync.ts`, `scripts/lib/packed-kernel-modules.ts`, and
  the generated table inventory, `packages/shared/src/lib/db/tableInventory.generated.ts`, which
  is regenerated and never merged by hand.

#### Product decisions of 18 December 2026

Source: product decision (Marta, Artur), 18 December 2026. On P11 and P12 the product owner's word
decides. Each row closes a question that version 4.5 left open; the last column names the sections
that apply it.

| # | Question | Decision | Applied in |
|---|---|---|---|
| P1 | Scope of the first delivery | Phase 1 alone. The wider first release proposed in the design review of #11480 (phase 1 plus three items of phase 2) is not adopted | 4, unchanged |
| P2 | What a window without a known reason shows | "Unavailable" — the word the prototype's legend already uses | 10, 12 |
| P3 | The reason entered in this module's own unavailability form | Shown on the timeline. The reason of a leave from `staff` is not shown; such a window reads "Unavailable". How, without going against decision 1c, is the second question to the maintainer below | 10, 20, 21 (question 2), 22 (step 10), 23 |
| P4 | Switching single sources and providers off | On the settings screen in phase 1, as version 4.5 specifies | 7.5, 20 |
| P5 | Text an erasure leaves in place of a name | "Removed person" | 14 |
| P6 | Unavailability under the `reject` mode | It refuses the write — the prototype is right (screen 3) and the earlier text of section 9 was not | 9, 10, 12, 13, 20 |
| P7 | Confirming the changes on approved screens | Asked of design in the pull request, in its description or a comment | below |
| P8 | Erasure of a team member | Takes their subject out of use, as section 14 specifies | 14 |
| P9 | Who sees unavailability | Only a user who holds `planner.view` next to `bookings.view`; without it no window is shown. Applied with the registry's view feature added (`staff.view`, `resources.view`), as the visit example checks it, and with conflicts that carry no dates for anyone else (audit of 18 December) | 5, 10, 12, 13, 25 |
| P10 | A person entered by hand | A person in a reservation is linked to a person in `customers`; a reservation with an unlinked person is not possible. The risk of section 25 on unlinked targets narrows to a person typed as a target of kind `other` (Low) | 4, 7.4, 12, 13, 14, 19, 25 |
| P11 | The eleven-hour limit of the day-of-window rule | A documented limit of phase 1; no remedy in phase 1; reconsidered once all phases are delivered (below). Its two open points are answered by P15 | 8, 13, 21, 25 |
| P12 | A crew's unavailability | Out of scope: phases 1 and 2, the MVP, have no crews. A roadmap note below, not a contract. Crews leave phase 1 too (P14) | below; 6 |
| P13 | The preparation changes in the platform | Two pull requests: the planner function, then `staff` on it | 22, 23 |

**P11, the product owner's reasoning, in summary.** The shifted day needs four conditions at once:
an all-day entry written in planner's old editor before planner's fixes (#8110, #13068); a server
whose zone is not UTC and is neither the organization's nor the subject's; and a subject at least
twelve hours from the server's zone. New entries, HR leave and entries from this module's form are
read correctly. The effect is a block shown one day off. The workaround is to correct the old
entries in planner; nothing changes in this module. Two points stay with the owners, because they
meet P6 and the text of section 8; both are answered by P15 below. Section 8 now states the bound
as twelve hours from the zone of the server that wrote the entry, and says that under `reject` a
shifted window can refuse a write on the neighbouring day.

**P12, a roadmap note, not a contract.** A crew's unavailability, when crews come, follows from
unavailability entered on the crew's own row of the timeline or calendar; leave of a single member
does not make the crew unavailable. Crews themselves are out of phase 1 and the MVP (P14): the
`staff_teams` provider and the "Team" kind of screens 2 and 9–12 are not delivered; the prototype draws
them because it shows all four phases. The architecture keeps the way open: the provider contract
is public and the same for built-in and foreign plugins, a subject's kind is not a fixed list in
the database, and the engine, the timeline and the data model do not branch on the kind (sections
6, 7.3). Crews can come later as one more provider, with their unavailability read as this note
says.

#### Product decisions of 21 December 2026

Source: product decision (Marta, 2026-12-21). Each row answers a point version 4.6 left open with
the owners; no point stays open with them.

| # | Question | Decision | Applied in |
|---|---|---|---|
| P14 | Crews (`staff_teams`) in phase 1 | Out of phase 1 and the MVP. The `staff_teams` provider and the "Team" kind leave phase 1. The provider contract stays open so that crews can be added later; a roadmap note together with P12 | 3, 4, 5, 6, 7.3, 13, 21, 22, 23, 25 |
| P15 | The two discrepancies of P11 | The limit stays, as a corner case. The bound is twelve hours from the zone of the server that wrote the entry; under `reject` a shifted block can refuse a write on the neighbouring day | 8, 13, 25 |
| P16 | The `kind` column of targets (P10) | Approved: `person` or `other`, fixed when the target is created. The collision with phase 4's provisional target is a point for phase 4 and does not hold up phase 1 | 7.4, 19 |
| P17 | A write when the windows cannot be read | Under `reject` it is refused, as a known window refuses it (P6), with 503 as the visit example does; under `advisory` it passes with a conflict marked `unknown` | 5, 9, 12, 13, 14, 19, 20, 25 |
| P18 | Who sees unavailability blocks (P9) | Approved: `planner.view` and the registry's view feature (`staff.view` or `resources.view`) next to `bookings.view`. Everyone else sees a conflict without dates | 5; 10, 12 and 13 unchanged |

#### Questions to the maintainer

Two questions. Nothing else of phase 1 waits for them.

**1. Does the preparation work change the source of `staff`?** The review says two things that
meet in `staff/lib/availabilityWindows.ts`. On decision 5: "This keeps `staff` untouched in
Phase 1". On decision 3: "Prefer **Option B** in a small prep PR (move
`staff/lib/availabilityWindows.ts` onto the shared pure expansion function…)". The owners decided
that, if `staff` moves, it is a pull request of its own after the planner one (P13).

Since version 4.5, #13068 (merged into `main` on 18 December 2026) changed planner's
`getMergedAvailabilityWindows`: a one-off rule now expands to its stored start and duration and its
excluded dates are honoured. `staff` reaches its one-off rules through that function, so the change
of values version 4.5 attributed to the preparation is already on `main`, and pull request 1b would
change no value we know of (section 5). The question is now one of structure only, and either
answer costs this module nothing:

- **A (the plan).** Two pull requests: the function in `planner`; then `expandExplicitRules` of
  `staff` on it, as a refactor whose route tests pin today's values.
- **B.** No source file of `staff` changes now; the function and planner's merge coexist. Then we
  need to know where a parity test may import `buildStaffAvailabilityWindows` from: in
  `packages/bookings` it is a compile-time import from `staff`, which the review rules out, and in
  `planner` it turns planner's tests toward `staff`.

**2. May the module show the reason picked in its own unavailability form (P3)?** Decision 1c
answered "**Alternative 2 (dates only, no `reason` in Phase 1).**", on the ground that "Returning
HR leave reasons to holders of `planner.view` is looser than `staff`'s own
`staff.leave_requests.manage` rule, and distinguishing leave mirror rules inside `bookings` couples
`bookings` to `staff` internals." The owners want the reason of this module's form shown and the
reason of a leave not shown. Two ways; neither is chosen here:

- **A copy of its own (what we would propose).** After the form's write to planner succeeds, the
  screen sends the rule's id and the picked reason — the dictionary entry and its label — to a
  route of this module, which keeps them in a table of its own, `bookings_unavailability_labels`
  (rule id, subject, entry id, label encrypted). The timeline read adds that label to a window whose
  rule has one; every other window reads "Unavailable". Planner's reason column is never read and a
  leave's mirror rule is never told apart: a leave simply has no row. The route checks on the server what the screen
  cannot be trusted with: the rule exists in the tenant and organization and belongs to the
  subject; the caller holds `planner.manage_availability`; the label is resolved from the
  dictionary entry id, never taken as text. The server cannot tell that the rule came from our
  form — a leave's mirror rule is a planner rule like any other, and telling them apart is the
  coupling decision 1c ruled out — so "a leave has no row" is a convention of our screen, not a
  guarantee: a user with planner's write feature could label a leave's rule. The price besides: a
  second write after planner's, so a failure leaves the window reading "Unavailable" until the form
  retries; a reason changed later in planner's editor, which emits no event, is not seen, so the
  label can be stale; a rule deleted in planner's editor emits no event either (section 9), so the
  scan removes rows whose rule is gone; and one more table for privacy — "Sick" about a named
  person is health data, so its rows for people belong to the class `bookings.staff_subjects`
  (section 14), encrypted, exported and erased with the member; rows for resources hold no person.
  It also goes against two sentences of this document as written — "creates no unavailability table
  of its own" (section 10) and the rejected "own unavailability table" (section 5) — which the
  table only meets because it holds a label, not a window.
- **Read from planner.** The loader selects `unavailability_reason_value` for the rules this
  module wrote, recognised by a list of their ids the module keeps. It reads the column decision 1c
  took out of the read and still needs the list of ids, so we do not propose it.

Either way the reason is shown to holders of window access (P9, section 5) — the gate the review
found looser than `staff`'s for leave reasons. In its favour, on `main` today: planner's own list
route already returns a rule's reason to holders of `planner.view` (`planner/api/availability.ts:35`),
and so does the `staff` windows route for rules that are not a leave's
(`staff/api/availability/windows/route.ts:142`, `staff/lib/availabilityWindows.ts:123`); only a
leave's reason needs `staff.leave_requests.manage` (`route.ts:143`). So `planner.view` is already
the gate for exactly the data P3 wants to show. We ask: is a copy of its own acceptable under
decision 1c, and is `planner.view` the right gate for a reason such as "Sick" entered here? Until
the answer, every window reads "Unavailable"; the route, the table and the label in the timeline
read are the conditional part of step 10, and no phase 1 table list in section 7 includes them yet.

#### Decisions for the maintainers that are still open

None of them holds up phase 1. The review of 17 December did not answer them; they keep their
numbers.

11. **The `customers` calendar on the shared `ui` schedule view.** Proposal: a follow-up issue
    owned by `customers`. Alternative: part of phase 2 of this work.
13. **Splitting this document.** Proposal: not before phase 1; when phase 2 starts, it gets its own
    specification with schema-level contracts, and this document becomes the roadmap, the way `wms`
    is organised. Alternative: split now.
14. **The idempotency scope of public requests.** Proposal: "organization + page", as section 4
    fixes it in phase 1 for phase 4. The other defaults of self-service booking (section 19) —
    login, abuse limits, the waiting time, what the customer sees — are confirmed with phase 4's own
    specification. Alternative: leave the scope open and accept a contract change in phase 4.

#### For design to confirm, in the pull request

The phase 1 screens of `.ai/prototypes/bookings-module/` were approved by design in #11480. This
document does not change the prototype. The points below go to design in the pull request — in its
description or a comment (P7) — and none is decided here. Screen numbers and names are the
prototype's; lines are of `index.html`.

- **Unavailability without a reason (P2, P9).** Screens 2 Timeline, 3 Timeline — edit mode, 5
  Booking card and 6 Place an unplaced booking show "Cleaning" on the hatched block of Theatre A
  (`:257`, `:333`, `:429`, `:478`); screen 3 says "blocked by Cleaning" in a refused change
  (`:317`) and "conflict: Cleaning" in a bar's tooltip (`:334`). A window with no reason the module
  may show reads "Unavailable", the legend's word (`:275`). A user without window access sees no
  blocks and no "Hide unavailable" chip (`:238`); a conflict on their bar says "Unavailable" with no dates.
- **The reason from screen 7 Unavailability (P3).** If the maintainer accepts how it is kept, a
  window written through screen 7 shows the picked reason on its block, as "Cleaning" is drawn
  today; a leave shows "Unavailable". The form does not change.
- **The refusal under Block (P6).** Screen 3's refused change (`:317`) stays a refusal; it names
  the subject as unavailable on the day, without a reason unless P3's applies. A user without
  window access is refused too and is told only that the subject is unavailable during part of the
  reservation, with no dates; whether that is enough is for design. A write is refused under Block
  also when the subject's unavailability cannot be read (P17); its message says that the
  reservation cannot be checked against unavailability right now.
- **Screen 1 Bookings settings (P4).** An "In use" switch per source, built-in ones included, next
  to the severity column (`:183`–`:184`), and a list of providers with the same switch; a provider
  switched off shows on screens 9–11 in states the prototype already draws.
- **A person target is a customer (P10).** Screen 13 Targets has the filter "Customer: Any /
  Linked / Not linked" (`:810`), a row "Jan Kowalski" with no customer and the menu item "Link a
  customer" (`:830`), and an edit form with a typed "Name" and an optional "Customer" (`:844`).
  After P10 the form first asks whether the target is a person; a person is picked from
  `customers` or created there and takes its name from that record; "Not linked" is left only for
  targets that are not people. Screen 4 Booking form offers "Jan Kowalski — no customer" in the
  target picker (`:380`, `:381`); such a person is no longer there. In later phases, screen 21's
  customer list shows "no customer" (`:1030`) and screen 25 offers "Leave unlinked" (`:1222`).
- **Erased names (P5).** "Removed person" in place of the name on screens 2–6, 8, 9 and 13.
- **Crews out of phase 1 (P14).** Screens 9 Subjects, 10 New subject and 11 Add existing subjects
  draw a third kind, "Team": the "Team" chip (`:636`), the "Night team" row (`:654`) and its note
  (`:667`), the "Team" state of the new subject form with a team name and members (`:678`, `:688`,
  `:697`–`:698`), and the tab "From Staff, teams" (`:727`). The screens' descriptions name teams
  too: screen 9's "vets, nurses and teams side by side" (`:623`), screen 10's "a person and a team
  go to Staff" (`:676`) and its note on "the members of a team" (`:711`). Screen 2 has a "Night
  team" row (`:273`) and screen 12 a "Teams" category (`:767`). So screens 2 and 9–12 are
  concerned. Phase 1 offers the kinds person and thing only; teams stay in the prototype as a later
  phase.

Nothing visible changes from reading `staff` through the query engine — the same tabs on screen 11
(`:727`), names and registry links on screen 9 (`:651`–`:655`) — nor, inside this module, from the
first question to the maintainer.

## 22. Implementation plan

Each step is testable on its own and leaves the application working: the module can be enabled
after any step, and what is not built yet is simply not there.

### Phase 1: occupancy core

**How it reaches `main`.** In three pull requests, in the order the review of 17 December 2026
asked for ("Land small `planner` prep PR first") and the owners set on 18 December (P13 of
section 21). Step 1 is the preparation, in two pull requests of its own: **1a**, the expansion
function in `planner`; **1b**, `staff`'s expansion of explicit unavailability rules (`expandExplicitRules`, one-off and
repeating) moved onto it. They touch `planner` and
`staff` and nothing of `bookings`, and they are the only part of this work that changes a module
other than `bookings`. Whether 1b is sent at all is the first question section 21 puts to the
maintainer. The **bookings pull request** is steps 2–13, built so that each step
can be read on its own. No step changes `notifications` or `customers`, and after the review none
adds a service, a route or a file to `staff`.

**Three rules hold for every step,** instead of being steps of their own:

- *Guards ship with the route.* A step that adds a hand-written write route wires the mutation
  guard registry (`runRouteMutationGuards`, as `packages/core/AGENTS.md` requires of custom write
  routes), the command interceptors and the "before" lifecycle events on that route in the same
  step, through the shared write path (section 20). No route exists, even between two steps,
  that writes without them.
- *Translations ship with the screen.* A step that adds user-visible text adds its keys in every
  locale the sync check requires.
- *Tests ship with the behaviour.* A step adds the rows of section 13 that describe what it built;
  the list after the steps says which.

1. **Preparation: the expansion function in `planner` (1a), and `staff` on it (1b).**
   Pull request 1a: `expandUnavailabilityWindows` in `planner/lib/unavailabilityWindows.ts` with its
   three types, as section 5 specifies: pure, the precedence that matches `staff`, one-off rules
   expanded as stored — as planner's own merge does since #13068 — each window with its rule's zone
   and source and no reason, and its unit tests. It also exports the existing `parseRrule` and
   `shouldExcludeOccurrence` of `planner/lib/availabilityMerge.ts`, bodies unchanged, which the
   function reuses (section 23). `PlannerAvailabilityService`, its registrar and
   `getMergedAvailabilityWindows` are not touched. Pull request 1b, after 1a:
   `expandExplicitRules` of `staff/lib/availabilityWindows.ts` calls the function; leave, pending
   leave, the mirror filter, "outside working hours", merging and the reason gates stay in `staff`.
      1b changes no value of `GET /api/staff/availability/windows` we know of since #13068
   (section 5); it ships route tests that pin today's values for the cases section 5 lists
   (section 13), and only if a test shows a difference does it state it and update
   `.ai/specs/2026-11-22-calendar-staff-availability.md`. *1b waits for the answer to the first question of section 21; 1a does not.*
2. **Module skeleton.** The package `packages/bookings` (`@open-mercato/bookings`, with its
   `package.json`, `AGENTS.md`, `README.md` and build setup) and the module in
   `packages/bookings/src/modules/bookings`: entities of section 7 with their constraints, the
   migration and the schema snapshot, `acl.ts`, `setup.ts` with `defaultRoleFeatures`,
   `encryption.ts`, `events.ts`, and the two declarations of section 14: `privacy.ts`, which claims
   every table of the snapshot in a data class or exempts it with a reason, gives every class a
   retention policy and declares the `bookings:retention-prune` schedule — the platform's privacy
   coverage test allows no unclaimed table, no class without a policy and no baseline entry — and
   `data-exit.ts` with `__tests__/data-exit.test.ts`. `setup.ts` registers the retention schedule
   from `seedDefaults`, and the worker on the shared `retention-prune` queue ships with it. The
   privacy handler is registered here and gains its export and erasure with the tables it reads,
   in steps 5 and 6. The module enables and shows nothing. Files outside the package, each needed for the build or for
   CI, as the packages `availability` and `ledger` have them (the two guard-test maps list
   `availability` and `customer_groups`):

   | File | What is added |
   |---|---|
   | `apps/mercato/package.json`, `apps/mercato/src/modules.ts`, `yarn.lock` | the workspace dependency and the module registration |
   | `packages/create-app/template/src/modules.ts`, `scripts/template-sync.ts`, `packages/create-app/src/lib/template-modules-parity.test.ts` | the registration in the application template, commented out with its install hint, as for every optional business package, and its entries in the template sync map and the parity test |
   | `Dockerfile`, `docker-compose.fullapp.dev.yml`, `starters/docker/compose.fullapp.dev.yml`, `docker/scripts/dev-entrypoint.sh` | the package manifest in both install stages, the prebuilt `dist`, the `dist` volumes and the package list of the dev entrypoint |
   | `.github/ci-scope.json`, `.github/workflows/package-previews.yml`, `.github/workflows/ci.yml` | the module under a CI area, the package in the preview list, and the step that runs the package's `test:pg-integration` script against a real Postgres, as `availability` and `cart` have it — CI configuration, approved by the review (decision 9 of section 21) |
   | `eslint.ds.config.mjs` | the `error`-severity `om-ds/*` override for the package's backend files |
   | `scripts/lib/packed-kernel-modules.ts` | the package in the packed-module list |
   | `packages/shared/src/lib/db/tableInventory.generated.ts` | regenerated by its script, never by hand; its `--check` runs in CI |
   | `packages/core/src/__tests__/optimistic-lock-editable-entities.test.ts` | `bookings: [...]` with the module's user-editable entities |
   | `packages/core/src/__tests__/record-locks-coverage.test.ts` | one `RECORD_LOCKS_DECISIONS` entry per entity listed above |
   | `upgrade-notes/unreleased/` | a fragment with the enabling steps of section 14 for existing installations |
   | `apps/docs/__tests__/gdpr-no-outbound-packages.json` | `"bookings": { "reason": … }` — phase 1 calls nothing outside the installation; the docs test `gdpr-subprocessors.test.mjs` fails on a workspace package that is in neither this file nor the outbound table of `sub-processors.mdx`. A later phase with outbound calls moves the package to that table |

   Four more files were touched by the changes that added `availability` and `ledger`. The module
   is built so that it needs none of them, and step 2 proves it by running their checks:

   | File | When it would need an entry | What the module does instead |
   |---|---|---|
   | `.ai/module-coupling-baseline.json` | a reference to another module that is not declared | declares every referenced module in `requires` or `optionalRequires`, with the label and the guard the check asks for (section 5); `yarn check:module-coupling --fail` passes with no new entry |
   | `scripts/agents-md-coverage-allowlist.json` | a module directory without a guide | the package ships exactly one module, and the coverage check accepts the package-level `AGENTS.md` for it |
   | `scripts/i18n-baseline.json` | never — it records old debt of values left identical to English, and CI rejects a new entry | ships every key in every locale, translated; a value that is rightly the same in two languages and that the check does not skip by itself goes to `scripts/i18n-values-allowlist.json`, the check's place for intended exceptions |
   | `.ai/qa/tests/cucumber-module-aliases.cjs` | Cucumber scenarios that load the module's files | none are planned (section 13); the resolver in that file already maps a package's generated files |

   Nothing under `packages/enterprise` or `packages/core/src/modules/configs` changes. Since
   #12643 subject export and erasure, retention, tenant purge and tenant return are driven by each
   module's own `privacy.ts` and `data-exit.ts` (section 14); the other inventories — record locks,
   the tenant-boundary manifest, database usage — are built at run time from ORM metadata and the
   generated table inventory above, and record locks are enabled for every resource by default. One enterprise test reads every package's schema snapshot: a column
   whose name contains `password`, `secret`, `token`, `hash`, `private_key` or `credential` must be
   on that test's own lists, and a table without `tenant_id` needs a parent rule there. So the
   module gives such columns only names those lists already hold (for example `request_hash` for
   the idempotency fingerprint) and keeps `tenant_id` on every table. A name outside those lists would need an
   edit under `packages/enterprise`, which a contribution from outside the core team cannot make.
3. **Pure engine.** Intervals, overlap and unavailability conflicts, the status matrix, working-day
   arithmetic, the coverage-gap count, the day-of-window rule. Pure functions with unit tests, no
   database.
4. **Settings.** Validators, the save command, `GET/PUT /settings` with its guards, the settings
   screen with its translations; defaults in memory until the first save; the zone change rule of
   7.5.
5. **Targets, categories, subjects.** Factory routes and `PUT /subjects` with its guards; the
   provider registry; the `resources` and `staff` plugins, both through the public provider type
   and reading through the query engine — the second behind the module check and `staff.view`,
   registered only when `staff` is enabled; the local row types and the
   import-boundary test; the provider switch of the settings; adding a new or an existing record;
   name refresh from the registries' events; the target kind, the required link of a person target
   to `customers` and its name from that record; `search.ts` for targets
   and subjects (7.7); export and erasure of targets and subjects in the privacy handler; the list
   and form screens with their translations. No file of `staff` changes.
6. **Reservation commands.** Create, update, save, place, unplace, move, resize, change status,
   apply changes; each hand-written route with its mutation guards, interceptors and the "before"
   events, inside the shared write path; the idempotency table; the target and subject locks and
   the conflict policy; the reported-conflicts table; undo.
   The availability service of section 20 with its built-in sources, the source register function,
   the factory with its `disabledSourceIds` option, the source severities and the per-organization
   source switch; the loader of planner's rules; the write asks the service under the locks, after
   the flush, with the transaction's entity manager and an engine built on it, both carried in the
   question. The privacy handler's export and erasure of reservations and notes.
7. **Reads.** The timeline read with row paging and the unplaced list's first page, the conflict
   read and the timeline read through the availability service, returning every source's intervals
   with kind and severity, the unplaced list, the occupancy service in the container; response enrichers applied by
   hand on the hand-written reads, and the query interceptors of those reads. An unavailability
   window is returned with its dates only (section 5).
8. **Scan and notifications.** No change to `notifications`: the module calls the existing
   `createForFeature`, always restricted to the organization and always with the tenant and the
   organization of the processed reservation or target in the call's context, never an ambient
   scope (section 12). The planner rule subscriber; the system scheduler entry, the worker on
   `bookings-scan`, the watermark of 7.5, coverage-gap and conflict notifications with their
   removal, browser events.
9. **Timeline screen.** The lazy `vis-timeline` component behind its one file, the board page,
   the reservation form and card, the unplaced list, the import-boundary test, the bundle check
   against the budget of section 24, translations. The dependency is approved (decision 6 of section 21); this step measures
   the built chunk against the provisional budget.
10. **Unavailability form.** The form that writes to the planner endpoint and calls the conflict
    read after success. Conditional on the second question of section 21: the route and the table
    that keep the reason picked in the form, its label in the timeline read, its privacy class and
    its rows of section 13; without an answer the step ships the form alone and every window reads
    "Unavailable".
11. **Customer tab.** The reservations tab injected into `detail:customers.person:tabs`, a spot
    `customers` already declares and renders. No file of `customers` changes.
12. **Extension points.** `extension-points.ts` with every host of phase 1 and the occupancy source
    registry. The `example` module is not touched (decision 15 of section 21). The guards, interceptors and "before" events are already on their routes from steps
    4–7; this step declares the hosts and proves them. Each spot and replaceable component gets its
    own hand-written test on the real screen — the platform has no generic one — so this step is
    budgeted per host, not as one task.
13. **Closing checks.** The translation sync check over every locale; the Playwright rows of
    section 13 that need the whole module on screen; the evidence of section 24. This step adds no
    behaviour, so nothing waits for it to become correct.

Which rows of section 13 ship with which step:

| Step | Rows of section 13 |
|---|---|
| 1a | expansion function in planner; expansion function, existing callers |
| 1b | `staff` on the shared function |
| 2 | sensitive storage and search (the storage part); optional modules (the module enables alone); data exit; privacy and retention (the declarations, the coverage check, the schedule and its worker) |
| 3 | interval bounds; day of a planner window; time zones; coverage gap, read — as unit tests |
| 4 | settings; time zone change |
| 5 | targets and subjects; subject categories; categories; subjects; providers; name refresh; search; sensitive storage and search (the search part); customer link (the stored link); optional modules; privacy and retention (export and erasure of targets and subjects) |
| 6 | reservations; place / move / resize; status change; participants; conflicts, advisory mode; conflicts, reject mode; conflict policy; conflict with unavailability; locks on every occupancy write; compound Save; form save; undo; idempotency; occupancy sources; availability override; reading rules under the locks; privacy and retention (export and erasure of reservations and notes); optimistic-lock contract; the mutation-guard part of extension points |
| 7 | timeline read; "unplaced" list; occupancy service; security of reads and events; limits; API contracts |
| 8 | reconciliation scan; scan, one at a time; planner subscriber; notifications; notifications, many users; notifications, sender scope; events |
| 9 | board screen; forms (reservation) |
| 10 | forms (unavailability) |
| 11 | customer link (the tab) |
| 12 | extension points |
| 13 | permissions, on the finished screens; whatever of the rows above needs every screen present |

### Phase 2: hours and calendar views

1. Minutes as a duration unit in commands and forms; the comparison of mixed units (18).
2. Working windows from the same loaded planner rules; `outside_working_hours` (18).
3. Buffers on categories (18).
4. The `confirm` mode, `bookings.override_conflict`, the confirmation dialog (9).
5. Zone-aware day bucketing, the optional drag handler and the export of the calendar in the `ui`
   schedule view; then the calendar screen with its toolbar injection spot (11, 20).
6. Hourly scale on the timeline; second participant on the form.

### Phase 3: services and pools

1. Service tables and the booking section injected into the product form (16); services defined in
   code — `defineBookableService`, `seedBookableServices`, the definition key and the checksum, the
   sixth provider question, answered for `staff` by reading its team roles through the query engine (6, 16).
2. Service lines on the reservation: the lines table, merging of requirements, the write input and
   the card; price copy per line and the total (16).
3. The fifth provider question, pool members, cursors and picking under locks (17); the strategy
   registry with `round_robin` and `registerBookingsPickingStrategy` (20).
4. The free slots read (17).
5. The unit `days` and the definition of a day (18).

### Phase 4: self-service booking

1. Pages and their screens (19).
2. The public routes and the public request command, on the `checkout` pattern (19).
3. Requests, consents, the confirmation state, expiry and clear jobs, the marker on a soft-deleted
   provisional target (19).
4. Confirmation screen with customer matching (19).
5. Payment through `checkout` (19).

## 23. Migration and backward compatibility

The module is new, so it breaks nothing that exists. What it adds becomes a contract on its first
release, under the rules of `BACKWARD_COMPATIBILITY.md`:

| Surface | What the module adds | Class after release |
|---|---|---|
| event ids | every id in the list of section 12 — `bookings.booking.*` including `changed`, `creating` and `updating`, `bookings.conflict.detected`, `bookings.coverage_gap.detected`, the target, subject, category and settings events — and those of later phases | frozen |
| command ids | the ids named in section 12 | stable — interceptors and the audit log key on them |
| ACL features | `bookings.view`, `bookings.manage_bookings`, `bookings.manage_settings`, and those of later phases | frozen |
| notification types | `bookings.conflict`, `bookings.coverage_gap`, `bookings.request`, `bookings.request_expiring` | frozen |
| widget spot ids and extension hosts | every host in the module's `extension-points.ts` (section 20) | frozen |
| DI keys | `bookingsOccupancyService`, `bookingsAvailabilityService`, `bookingsPrivacyHandler` (section 14) | stable |
| privacy and data exit | the data class ids `bookings.customer_bookings` and `bookings.staff_subjects`, the schedule key `bookings:retention-prune` and its worker on the shared `retention-prune` queue, the `data-exit.ts` declaration (section 14) | stable; classes, tables and allowed fields only added |
| provider registry | the registry of subject providers (section 6) — no DI key, because one key holds one implementation: `registerBookingsSubjectProvider`, `getBookingsSubjectProvider`, `listBookingsSubjectProviders`, the type `BookingsSubjectProvider`, the import path `lib/providers`, and the provider keys `resources` and `staff` (a provider for crews, later, adds a key); listed in the module's `AGENTS.md` | stable from the first release; only optional fields added to the provider type |
| availability contract | `createBookingsAvailabilityService` with its options `sources` and `disabledSourceIds`, `listBookingsOccupancySources`, `registerBookingsOccupancySource`, `registerBookingsPickingStrategy`, the source and strategy types, the ids `unavailability`, `working_hours` and `round_robin`, the import path `lib/availability` (section 20) | stable from the phase that ships each part (strategies: phase 3); only optional fields added, so an existing source or strategy keeps compiling |
| services in code | `defineBookableService`, `seedBookableServices`, the definition type, the import path `lib/services`, the rule that an administrator's change wins over a later seed (section 16) | stable from phase 3; only optional fields added |
| queue and scheduler | the `bookings-scan` queue, the `bookings-requests` queue (phase 4) and the fixed UUID of the scheduler entry | stable |
| API routes | the routes of section 12 | stable; fields only added |
| database | `bookings_*` tables | additive only |

Three changes touch modules that already exist. Version 4.3 listed five; the changes to
`notifications` and `customers` are no longer needed, because `main` already has what they were to
add, and after the review of 17 December 2026 no service is added to `staff` (section 21).

- **`planner`**: one new exported pure function, `expandUnavailabilityWindows`, with three exported
  types, in a new file `planner/lib/unavailabilityWindows.ts` (section 5). It is additive: a new
  import path and a new signature, stable once released. It reuses planner's existing opt-in
  timezone-aware recurrence machinery. 1a also exports two existing helpers of
  `planner/lib/availabilityMerge.ts`, `parseRrule` and `shouldExcludeOccurrence`, with their
  bodies unchanged, so that the function reuses planner's parser instead of copying it — additive,
  stable once released. `PlannerAvailabilityService`, its registrar, the existing function, its
  signature, its default UTC behavior and its callers are not touched.
- **`staff`**: no new surface. In the second preparation pull request (1b) one internal function of
  `staff/lib/availabilityWindows.ts` calls planner's new function, and
  `GET /api/staff/availability/windows` — a stable route — keeps its URL, its response schema and,
  since #13068 changed planner's handling of one-off rules on `main`, its values (section 5). 1b
  ships route tests that pin them; whether it is sent at all is the first question section 21 asks
  the maintainer. This module itself reads two entities of `staff`
  through the query engine and depends on their table and column names, which the schema rules of
  `BACKWARD_COMPATIBILITY.md` keep additive-only (section 6).
- **`ui`** (phase 2): the calendar view puts entries into days by the zone it is given, and can let the
  caller drag an existing entry. Without a zone, and without a drag handler, it keeps today's
  behaviour, so no existing caller changes.

Conditional, only if the maintainer accepts the second question of section 21 (P3): the table
`bookings_unavailability_labels`, its route and its rows in the class `bookings.staff_subjects`
are added in step 10, inside this module; nothing outside it changes. Without that answer none of
them exists.

Enabling the module on an existing installation needs two manual steps — setting the organization's
time zone and syncing role permissions (section 14). The change ships them as a fragment under
`upgrade-notes/unreleased/`.

There is no deprecation: nothing is renamed or removed. The rename of the module from `reservations`
to `bookings` happened before any release, in text only.

## 24. Frontend architecture contract

### Server and client boundary

| Route or surface | Server root | Client islands | Data owner |
|---|---|---|---|
| `/backend/bookings` (timeline) | `page.tsx` | timeline board, reservation dialog, details card, unplaced list | `GET /timeline`, commands |
| `/backend/bookings/targets`, `/subjects` | `page.tsx` | `DataTable` and `CrudForm` | factory routes |
| `/backend/config/bookings` | `page.tsx` | settings form | `GET/PUT /settings` |
| calendar view (phase 2) | `page.tsx` | the `ui` calendar view | calendar read |
| product form section (phase 3) | `catalog` page | injected booking section | services routes |
| `/book/{slug}` (phase 4) | `page.tsx`, public | the booking steps | public routes |

No page root is a client file.

### Client files

| File | Why client | Heavy dependency |
|---|---|---|
| the timeline component | drag, resize and zoom of bars | `vis-timeline`, loaded lazily, only here |
| the reservation dialog | live conflict preview while typing | none |
| the booking steps (phase 4) | slot picking without reloads | none |

### Guardrails and budgets

- `vis-timeline` and every package of its tree (section 11) are imported only by the one timeline
  file and only through a dynamic import; the module's import-boundary test fails otherwise.
- No new provider at the application root; the timeline state lives in the page.
- The timeline read is one request per view (section 12), so the page does not fan out requests;
  refetches after events are debounced (section 11).

| Budget | Value |
|---|---|
| new page-root client files | 0 |
| `vis-timeline` and its styles in any chunk but the timeline route | 0 |
| requests on opening the timeline | 1 — the timeline read carries the calendar state and the first page of the unplaced list |
| timeline route chunk added by the library, including `moment` and the rest of the `vis-timeline` tree | at most 170 KB gzipped, measured in the bundle check on the built chunk. The budget is provisional: it rests on an estimate of about 161 KB taken from the minified standalone file the library publishes, not on a build (section 11); the earlier figure of 150 KB was set before any measurement. Step 9 reports the built number, and if it exceeds 170 KB the budget and the library go back to the maintainers together |

### Evidence before merge

- a Playwright load of the timeline page and of each new screen,
- the key interactions: drag a bar, resize a bar, create from the dialog, confirm a warning
  (phase 2), book from a public page (phase 4),
- the platform's client-boundary check,
- a bundle check that `vis-timeline` is absent from every chunk but the timeline route.

## 25. Risks and impact review

Risks of phase 1 come first; later phases are marked.

#### Personal data in browser events
- **Scenario**: a reservation write is broadcast to the browser; the stream filters by organization,
  not by feature, so every signed-in user of the organization receives it.
- **Severity**: High
- **Affected area**: patients' and guests' names, all users of an organization
- **Mitigation**: the platform sends the browser the payload the event was emitted with, so no reservation event
  is marked for the browser; one dedicated event, `bookings.booking.changed`, carries identifiers,
  window, status and kind only, and screens refetch through routes that check `bookings.view`
  (section 12). Marking any other event for the browser is a review stop.
- **Residual risk**: a user without the feature learns that a reservation changed and when, not for
  whom.

#### An organization without a time zone
- **Scenario**: the module is enabled and nobody saves the settings.
- **Severity**: Medium
- **Affected area**: the writes listed in 7.5 and the timeline of that organization
- **Mitigation**: those writes and the timeline answer 409 `settings_required` and the screens send the
  administrator to the settings; lists still work; the scan skips the organization; the enabling
  instructions make "set the zone" the first step (sections 7.5, 14).
- **Residual risk**: the module is unusable until the zone is set — on purpose, instead of guessing.

#### Two scan runs on one organization
- **Scenario**: two workers, or a run longer than the hourly tick, process the same organization.
- **Severity**: Medium
- **Affected area**: duplicate notifications, two watermark writes
- **Mitigation**: a per-organization try-lock, the watermark re-read inside it, worker concurrency
  of one (section 9).
- **Residual risk**: none known.

#### Two occupancy engines
- **Scenario**: two engines book the same thing and neither sees the other's bookings. Today
  there is one such pair: the calendar's visit example in the `example` module and `bookings`,
  for the same doctor or room. If the open pull request #11503 merges there is a second:
  `property_management` books its property units in its own tables, and a unit that an
  application also registers as a subject here could be booked twice.
- **Severity**: High where both engines are enabled for the same subject; none for an application
  that enables one of them, or whose engines reserve different things.
- **Affected area**: double bookings across the calendar, `property_management` and reservations
- **Mitigation**: the claim of section 1 is limited to the subjects this module reserves. Any
  engine can be made visible to `bookings` without changing it, by registering an occupancy
  source (section 20). The other direction needs a change in the other engine: for the visit
  example and for `property_management` the review of 17 December 2026 decided that phase 1 changes
  neither (decisions 15 and 16 of section 21).
- **Residual risk**: phase 1 ships with both pairs
  blind to each other. A product that enables two engines for the same subject registers the
  other one as an occupancy source, and then a visit warns or blocks in `bookings`, by its
  source's severity, while a reservation still does not stop a visit.

#### `staff` moves and the build breaks
- **Scenario**: the module imports a type or an entity from `staff`; when `staff` leaves core, the
  build fails.
- **Severity**: High
- **Affected area**: every application with reservations
- **Mitigation**: the plugins name entities, columns, features and paths of `staff` as strings,
  declare the rows they read as local types, check that the module is enabled before every read,
  and an import-boundary test forbids any import from `staff` (section 6).
- **Residual risk**: none for the build, while the test stands.

#### `staff` changes a table or a column the plugins read
- **Scenario**: the `staff` plugin reads `staff:staff_team_member` through the query engine. `staff` renames an entity class — which changes the
  entity id — or a column, in core or after it has moved to its own package and repository.
- **Severity**: Medium
- **Affected area**: people: the "add existing" list, names, card links, schedules
- **Mitigation**: table and column names are protected as additive-only schema by
  `BACKWARD_COMPATIBILITY.md`; the plugin reads the columns section 6 lists, of one table, and nothing else; the
  provider tests of section 13 run against the real `staff` module and fail on a break; a plugin
  that fails is reported as `bookings.provider_failed` and its rows become read-only instead of
  breaking the timeline (section 14).
- **Residual risk**: entity ids are not listed as a frozen surface, and `staff/AGENTS.md` calls
  its entity classes module-internal. After the extraction of `staff` the two modules are released
  from different repositories, so a break would be seen by this module's tests on the next update
  of `staff`, not by `staff`'s own. The maintainer's review of 17 December 2026 chose this over a
  directory service in `staff` (decision 5 of section 21).

#### `staff` is absent or has moved out of core
- **Scenario**: an application enables reservations without `staff`, or `staff` leaves
  `packages/core` as planned.
- **Severity**: Medium
- **Affected area**: people, the unavailability form
- **Mitigation**: no hard dependency; the people plugin checks that `staff` is enabled and is
  not registered without it; the module builds and runs for things (sections 5, 6).
- **Residual risk**: without `staff`, planner refuses rule writes, so inspections cannot be entered
  from our screen — planner's limitation, until it has an access path without HR.

#### Two writes take the same slot
- **Scenario**: two users, or two customers on a public page, write the same subject into the
  same window at the same moment; both checks see the slot free before either commits.
- **Severity**: High
- **Affected area**: reservation writes, pools, public pages
- **Mitigation**: in every mode, and for every pool pick, the check and the write run in one
  transaction after advisory locks on the target and the subjects, taken in a fixed order; the lock code
  asserts it runs inside a transaction (sections 9, 17).
- **Residual risk**: under `advisory` two overlapping writes both pass — by design, the conflict is
  shown and reported.

#### A slow occupancy source holds the locks
- **Scenario**: a product source runs a heavy query, or calls an external calendar, inside the
  write transaction; every write for its subjects waits behind it.
- **Severity**: Medium
- **Affected area**: reservation writes, pools, public pages
- **Mitigation**: the contract says a source reads the database in bulk and calls no external API;
  external busy time is mirrored by the source module's own sync first (section 20); the write
  logs the time each source took, by source id.
- **Residual risk**: the contract cannot be enforced in code; a badly written source slows the
  writes of its organization until it is fixed or removed from the set.

#### A blocking source is down
- **Scenario**: an organization sets its external calendar to `blocking`; the calendar's sync
  stops, or the source throws, and the source answers `unknown`.
- **Severity**: Medium
- **Affected area**: staff writes; public pages
- **Mitigation**: staff can still book, with a warning naming the source, and under `confirm` only
  with a confirmation; the public page and the automatic pick treat the subject as busy, so no
  customer books into an unknown slot (section 20). Failing open for staff is chosen on purpose: an
  integration that is down must not stop an organization from booking.
- **Residual risk**: a staff write made while the source was down can stand on a slot the calendar
  had busy; the conflict read shows it once the source answers again.

#### Switching the unavailability source off ends refusals
- **Scenario**: an organization under `reject` switches the built-in `unavailability` source off
  (section 20). From then on no window is checked and no write is refused for one.
- **Severity**: Low
- **Affected area**: organizations that rely on `reject` to keep bookings off days off
- **Mitigation**: the settings screen says next to the switch that unavailability is no longer
  checked, also under `reject`. A provider switched off, or a provider's module disabled, no longer
  ends refusals: under `reject` a write that adds time for its subjects is refused with 503
  `unavailability_unknown` (section 9, P17).
- **Residual risk**: a reservation made while the source was off can stand on a window; the
  conflict read and the scan show it once the source is back on.

#### `reject` refuses while planner cannot be read
- **Scenario**: `planner` cannot be read, or a provider's module is disabled or the provider
  switched off. Under `reject` every write that adds time for the subjects concerned fails with 503
  `unavailability_unknown` until the windows can be read again (P17).
- **Severity**: Medium
- **Affected area**: dispatchers in organizations or categories under `reject`
- **Mitigation**: only the added time is refused, so a cancel, an unplace, a close or a shortening
  resize passes; categories under `advisory` book on, with a conflict marked `unknown`; the failure
  is logged as `bookings.planner_unreadable`; the visit example and this module's public pages fail
  closed the same way.
- **Residual risk**: under `reject`, booking the subjects concerned stops for as long as planner
  cannot be read; an administrator can set the category to `advisory` meanwhile.

#### A busy interval appears after the check
- **Scenario**: a product source reads another module's data — an external calendar mirror — and a
  busy interval lands there just after the write checked it.
- **Severity**: Low
- **Affected area**: reservation writes with product sources
- **Mitigation**: the next conflict read and the timeline show the clash; the source's module can
  notify from its own sync (section 20).
- **Residual risk**: for that moment the reservation stands on a slot that is no longer free; the
  module never moves it on its own.

#### A double submit creates two reservations
- **Scenario**: a user clicks save twice, or a public request is retried by the browser.
- **Severity**: Medium
- **Affected area**: create command, public request route
- **Mitigation**: the idempotency key on create, scoped to the user or the page, with a hash of the
  payload; the same key and payload return the first reservation, the same key with another payload
  is refused, keys expire after twenty-four hours (section 4).
- **Residual risk**: a user who opens the form twice and fills it twice gets two reservations; that
  is two decisions, not a double submit.

#### Adding a subject leaves a record in the provider's registry
- **Scenario**: the record is created in `staff` or `resources`, then our row fails.
- **Severity**: Low
- **Affected area**: adding subjects
- **Mitigation**: fixed order, the error carries the created record's identifier, the screen offers
  "add existing" instead of a repeated write; provider and identifier are unique (section 6).
- **Residual risk**: an orphan record in the registry until someone attaches it.

#### Unavailability written outside our screen is seen late
- **Scenario**: an inspection entered in the planner editor, or from our own form, creates a
  conflict; planner's rule commands emit no event, so nothing tells the module at once. A leave
  approved in HR does emit one.
- **Severity**: Medium
- **Affected area**: conflict notifications
- **Mitigation**: the timeline computes conflicts on every read; the scan finds it on the next local
  day at the latest; the HR leave event shortens it to seconds (section 9).
- **Residual risk**: a notification up to a day late for windows written outside HR; the screen is
  never late.

#### The day of an all-day window is wrong far from UTC
- **Scenario**: a whole-day window anchored to the midnight of a server in no known zone, for a
  subject twelve hours or more ahead of that server's zone or more than twelve hours behind it,
  lands on the neighbouring day; under
  `reject` it can refuse a write on that day (P15).
- **Severity**: Low
- **Affected area**: conflicts with unavailability on the day scale
- **Mitigation**: the anchor is recognised first — the rule's declared zone, then the subject's,
  UTC and the organization's — so HR leaves and rules written since #8110 are always right; only the
  last fallback reads the middle of the window (section 8).
- **Residual risk**: rows written before #8110 by a server in a third zone, for subjects twelve
  hours or more ahead of that server's zone or more than twelve hours behind it; a documented corner case of phase 1 (P11, P15). Planner does not re-anchor them; each goes away when its date is saved again.

#### Pull request 1b changes the `staff` calendar by accident
- **Scenario**: `staff` moves its expansion of unavailability rules onto planner's shared function
  (section 5). Since #13068 both paths expand a one-off rule as stored and honour its excluded
  dates, so no value of `GET /api/staff/availability/windows` should change; a difference between
  the two paths that nobody has found yet would change the staff rows of the CRM calendar. Version
  4.5 rated this Medium, when the change of one-off rules was still to come; #13068 made that change
  on `main` on 18 December 2026, outside this work.
- **Severity**: Low
- **Affected area**: the `staff` availability route and its one consumer, the `customers` calendar
- **Mitigation**: 1b adds route tests for the cases section 5 lists, written against the values
  `main` returns before the change, so any difference fails the build; it is a pull request of its
  own, judged and reverted apart from `bookings` and from the planner function.
- **Residual risk**: none for this module — it reads planner's rules through the function in
  either case. If the maintainer answers the first question of section 21 with B, `staff` keeps
  its path and the two may drift apart in later changes to planner; today they agree.

#### Planner's rules are read in pages under the locks
- **Scenario**: a reservation write holds its advisory locks while the loader reads planner's
  rules through the query engine, 100 rows a page. A leave is one rule per day, so a subject with
  many leave days has many rules, and the read is several statements, not one.
- **Severity**: Low
- **Affected area**: the time a write holds its locks; timeline reads of many subjects
- **Mitigation**: a write reads the rules of the subjects it touches only; the timeline
  reads the subjects of the page shown, outside any lock; the engine is built on the transaction's
  entity manager, so no second connection is taken while the locks are held (section 5). Section 13
  asserts both, against a real database.
- **Residual risk**: planner's rules have no date column to filter on, so every read loads all
  rules of the subjects asked about, old ones included, as the earlier proposal did.

#### A window written in planner during a write does not refuse it
- **Scenario**: under `reject`, a reservation write reads the windows under its locks while a
  planner user saves an inspection for the same day. Planner's writers take none of this module's
  locks, so the write passes and the window lands on it a moment later.
- **Severity**: Low
- **Affected area**: refusal by unavailability under `reject` (section 9)
- **Mitigation**: the screen's second request after a window write and the scan report the
  conflict, and the notification reaches the dispatcher; the reservation can always be moved,
  because a repair is never refused (section 9).
- **Residual risk**: under `reject` a reservation can exist inside a window for the time it takes
  the conflict to be reported. Taking planner's writes under this module's locks would need a
  change in planner and is not proposed.

#### A user who cannot see planner's windows is refused by one
- **Scenario**: a dispatcher without window access (`planner.view` and the registry's view
  feature) sees no unavailability (P9 of section 21), but every write of theirs is still checked
  against the windows: under `reject` it is refused, in every mode its answer, the bars and the
  conflict read show a collision, and the scan finds it.
- **Severity**: Low
- **Affected area**: the refusal message of the reservation form and the edit mode; conflict
  bars and the conflict read; `bookings.conflict` notifications
- **Mitigation**: for such a user a conflict of kind `unavailability` carries its kind and subject
  only — no window, no overlap, no reason (section 12); its notification goes only to holders of
  window access (section 12). The visit example avoids the question by refusing such a user with
  403 outright; this module lets them book and checks the write anyway (section 5). The wording is
  a point for design (section 21).
- **Residual risk**: such a user learns, for a time they chose, that a subject is unavailable in
  part of it, and by trying day after day could map when; not why, and not more than the time they
  asked about. Default roles are not affected: `employee` already holds `planner.view`
  (`planner/setup.ts:25`). It matters for custom roles; an administrator gives window access to
  those who need more.

#### A person typed as a target of kind `other` is not reached by a privacy request
- **Scenario**: a person target is always linked to `customers` (P10), but a target of kind `other`
  takes a typed name. An organization types a patient's name as such a target; a later export or
  erasure request for that person finds nothing in this module.
- **Severity**: Low
- **Affected area**: privacy export and erasure of targets, reservations and notes
- **Mitigation**: the form says, where the kind is chosen, that a person is a person target and is
  picked from `customers` (sections 7.4, 14); the privacy class matches by the link only, and
  section 14 says so, so the controller knows that such targets are found and renamed by hand.
- **Residual risk**: a free-text name cannot be matched to a person reliably, so a person typed as
  `other` stays outside automated requests.

#### Noisy organization in the hourly scan
- **Scenario**: one organization has far more reservations than others and slows the scan for all.
- **Severity**: Medium
- **Affected area**: `bookings-scan` queue, notifications of every organization
- **Mitigation**: the worker processes organizations one by one with a watermark per organization
  and target zone; the horizon is bounded (ninety days, the warning threshold); a late organization
  delays itself, not the day of the others, because each one's watermark is its own; request expiry
  has its own queue (section 19).
- **Residual risk**: on a single worker a large organization delays the ones after it within the
  same tick.

#### A public page is abused
- **Scenario** (phase 4): a script floods a page with requests and blocks every slot with
  unconfirmed requests.
- **Severity**: High
- **Affected area**: public pages, the organization's calendar
- **Mitigation**: rate limit per address and per page, origin check, requests expire after the
  page's time, staff see each request and can decline in bulk; a CAPTCHA can be added through an
  extension point (section 19).
- **Residual risk**: a slow, distributed flood within the rate limit holds slots until expiry;
  stated, and the reason the CAPTCHA point exists.

#### The public request command is reached without a user
- **Scenario** (phase 4): the only command that accepts a context without a user is called with a
  forged organization, or used to write more than a request.
- **Severity**: High
- **Affected area**: reservations of any organization with pages
- **Mitigation**: the route takes the tenant and the organization from the page found by slug,
  never from the body, as `checkout` does for its payment links; the command checks that the page
  is active and the service is on it, writes only a reservation and its request, and touches no
  other module (section 19).
- **Residual risk**: anyone with a page link can hold slots until expiry — the abuse risk above.

#### A typed e-mail puts a booking into someone else's history
- **Scenario** (phase 4): a visitor types another person's e-mail into the public form.
- **Severity**: High
- **Affected area**: `customers`, reservation history, personal data
- **Mitigation**: an anonymous request is linked to no person; staff link it at confirmation,
  choosing among the matches, or the customer logs in through `customer_accounts` (section 19).
- **Residual risk**: staff can still link the wrong person by mistake; `customers` has no merge
  tool, so a duplicate person created at confirmation stays until such a tool exists.

#### A customer's data outlives the retention
- **Scenario** (phase 4): a request is declined or expires; the contact fields are cleared after
  the retention, but a copy of the name or contact stays elsewhere — on the soft-deleted
  provisional target, in an audit entry, a stored notification or an event payload — or the
  clearing never runs because the scheduler is off.
- **Severity**: High
- **Affected area**: customers' personal data, the page's retention promise
- **Mitigation**: the contact fields are the only copy; the provisional target loses the name when
  it is soft-deleted; audit entries, notifications and events of a request carry identifiers only;
  clearing runs as a delayed job, with the hourly tick as a safety net (section 19). A test reads
  the request, the target, the audit entries and the notifications after the retention (section 13).
- **Residual risk**: the e-mails already sent to the customer; a backup taken before the clearing
  keeps the data until the backup itself expires. With the scheduler off, a lost clear job leaves
  the contact fields until the organization enables it, and a shortened retention applies only
  from the original date; `bookings.clear_job_failed` makes a failed job visible (section 13).

#### Free slots on a public page are expensive to compute
- **Scenario** (phase 4): anonymous visitors ask for free slots of a service with several pooled
  requirements over a long range.
- **Severity**: Medium
- **Affected area**: database load of the organization
- **Mitigation**: at most fourteen days per call; one bulk read of occupancy and windows for the
  pool members, the grid computed in memory; the page's rate limit applies (section 19).
- **Residual risk**: a large pool with a fine grid is still the heaviest read of the module; the
  grid step and the pool size are the levers.

#### A new production dependency for the timeline
- **Scenario**: `vis-timeline` is abandoned or conflicts with a later React version; its `moment`
  dependency is in maintenance mode and adds a second date library to the bundle.
- **Severity**: Low
- **Affected area**: the timeline screen, the timeline route chunk
- **Mitigation**: loaded lazily, closed in one file, replaceable without touching the view; the
  whole tree, `moment` included, counts toward the route's chunk budget (sections 11, 24).
- **Residual risk**: one file to rewrite. The chunk size is an estimate until step 9 builds the
  screen; a built chunk above the provisional budget reopens the dependency decision.

#### Migration and deployment
- **Scenario**: enabling the module, or a later phase, on a running installation.
- **Severity**: Low
- **Affected area**: database, default roles
- **Mitigation**: every migration creates tables or adds nullable columns and touches nothing that
  exists; permissions come from setup and the role sync command; settings have defaults in memory
  (section 14).
- **Residual risk**: none known; disabling keeps tables and data.

#### Tenant isolation
- **Scenario**: a read or a notification leaks another organization's reservations.
- **Severity**: Critical
- **Affected area**: every read, the occupancy service, notifications, public pages
- **Mitigation**: every row carries tenant and organization and every query filters by both;
  notifications go only to holders of the permission in the organization; a public page resolves its
  organization from the page, never from the request (sections 7, 12, 19); a test row for each read
  (section 13).
- **Residual risk**: none accepted.

## 26. Final compliance report — 2026-12-17, after the maintainer's review

This is a proposal, not an implementation. The report checks the design of phase 1 against the
rules of the core repository as they stand on `main` at `2982fa536a`; each row is verified again
against the code of each phase. It replaces the report sent for review the same day (version 4.4,
against `146e75f63f` and `965c32c6c5`), which is in the history of this file.

**What changed in the repository since that report.** `main` moved ten commits from `965c32c6c5`
to `2982fa536a`. The difference was read for every file this document cites:

- #12643 (`feat(gdpr)`) moved privacy, retention, tenant purge and tenant return into each
  module's `privacy.ts` and `data-exit.ts`, added the retention-policy requirement to the privacy
  coverage check, added `data-exit.ts` to `planner`, `resources`, `staff` and the `example` module,
  and made both files a rule of the root `AGENTS.md`. Sections 14, 19, 22 and 23 follow it.
- #12649 added the package `packages/calendar-sync` (a calendar sync hub) and an Enterprise Google
  Calendar provider. It is one more package wired into the application the way step 2 describes —
  `apps/mercato`, the Dockerfile, CI scope, the preview workflow and a real-Postgres step in
  `ci.yml`. The walk-through "An external calendar, without changing this module" in section 20
  was written before that package existed and was **not** re-read against it; it describes what a
  calendar module needs from `bookings`, not that package.
- Nothing changed in the source of `planner`, `resources` or `staff` beyond their new
  `data-exit.ts` and privacy declarations, in the module-coupling check, in the guard-test maps
  this document names, or in the visit example's availability code.

**What was checked for this report**, by reading the code on that revision — no build, no test
and no application was run:

- the query engine: its interface and options, how an engine is bound to an entity manager, the
  engine the container registers, the command transaction, base-table reads against index joins,
  decryption and the name match on encrypted columns
  (`packages/shared/src/lib/query/types.ts`, `engine.ts`, `__tests__/engine.trx.test.ts`,
  `packages/shared/src/lib/commands/flush.ts`, `packages/core/src/modules/query_index/lib/engine.ts`);
- the visit example: its advisory locks, the engine it builds on the transaction's entity
  manager, and its reads of `staff`, `resources` and planner's rules by string id
  (`apps/mercato/src/modules/example/lib/visitBookingSerialization.ts`, `visitAvailability.ts`);
- `staff`: the two entities and their columns, the default encryption map, its list routes, its
  access features, its guide, the window builder, the availability route and every test that pins
  them (`staff/data/entities.ts`, `encryption.ts`, `api/team-members.ts`, `api/teams.ts`,
  `acl.ts`, `AGENTS.md`, `lib/availabilityWindows.ts`, `api/availability/windows/route.ts`,
  `lib/__tests__/availabilityWindows.test.ts`, the route test,
  `__integration__/TC-STAFF-AVAILABILITY-WINDOWS.spec.ts`);
- `planner`: the rule entity and its columns, the merge function and its one-off path, the
  availability service and its registrar;
- the module-enabled registry and the module-coupling analyzer — which references it sees and
  what it accepts as a guard (`packages/shared/src/security/enabledModulesRegistry.ts`,
  `packages/cli/src/lib/module-coupling/analyze.ts`);
- the privacy and data-exit contracts and their checks (`packages/shared/src/modules/privacy.ts`,
  `privacy-coverage.ts`, `data-exit.ts`, `packages/shared/src/lib/retention/schedule.ts`,
  `prune.ts`; `packages/core/src/__tests__/privacy-table-coverage.test.ts`,
  `gdpr-enterprise-inert.test.ts`; `apps/docs/__tests__/gdpr-subprocessors.test.mjs` and
  `gdpr-no-outbound-packages.json`), with the declarations of `checkout`, `staff`, `webhooks` and
  `availability` as patterns;
- `BACKWARD_COMPATIBILITY.md` for database schema, API routes and what it says — and does not
  say — about entity ids;
- pull request #12970 and its review, and the issues and pull requests #4350, #11503, #5862 for
  anything new since the update was sent: nothing but automatic cross-references.

Not re-checked: phases 2–4 beyond the facts above; sections 7, 9, 12, 16–20 against the code
beyond the passages this version changed, which carry over from the report of 27 October;
`packages/calendar-sync` against section 20; the facts the version 4.4 report established and this
version did not touch (the `vis-timeline` tree, `notifications`, the `customers` extension points,
the files of step 2's table other than the new row); the `external/official-modules` submodule;
the repository's branch-protection settings. Two things were read from the repository's own use
and not from library source: that an engine built on a transactional entity manager runs its
statements in that transaction, and multi-column sorting in the engine.

### Files reviewed
- `AGENTS.md` (root) — including the new rule on `privacy.ts` and `data-exit.ts`
- `BACKWARD_COMPATIBILITY.md` — categories 2, 3, 4, 7, 8 and 9
- `.ai/specs/AGENTS.md`
- `.ai/docs/pr-workflow.md`
- `.ai/docs/module-development.md` — Privacy authoring
- `apps/docs/docs/framework/modules/privacy-and-data-exit.mdx`
- `.ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md`
- `packages/core/AGENTS.md` — API Routes (custom write routes), privacy and encryption
- `packages/core/src/modules/staff/AGENTS.md` — the dependency rule and the public surfaces
- `.ai/specs/2026-07-15-staff-member-directory.md` — what the service is and is not
- `.ai/specs/2026-11-22-calendar-staff-availability.md` — the route preparation pull request 1b
  moves onto the function; it does not state one-off semantics today
- `.ai/specs/2026-11-15-modularize-core-business-modules.md` — status and the recorded exception
- `upgrade-notes/versions/0.8.0-to-0.9.0.md` — the planner zone change
- carried over from 27 October, not re-read: `.ai/review-checklist.md`, `packages/ui/AGENTS.md`,
  `packages/events/AGENTS.md`, the Task Router guides for notifications, widgets and the queue

### Compliance matrix

Rows marked ↻ were re-checked or changed for this version; the others carry over.

| Rule source | Rule | Status | Notes |
|---|---|---|---|
| ↻ root AGENTS.md | No direct ORM relationships between modules | Compliant | identifiers only; `resources`, `staff` and planner's rules are read through the query engine by string entity id, with local row types and no entity import (sections 5, 6, 15) |
| `.ai/ds-rules.md` | Design system tokens and primitives | Compliant for phase 1 on the prototype; re-checked on the code | the phase 1 screens of the prototype were approved by design in #11480; phase 2 screens are not approved (section 21) |
| ↻ root AGENTS.md | Filter by organization and tenant | Compliant | every table and query (section 7); every read through the query engine carries tenant and organization (sections 5, 6) |
| packages/core/AGENTS.md | Every mutation is a command; side effects after commit | Compliant | sections 9, 15 |
| packages/core/AGENTS.md | API routes export `openApi` | Compliant | factory and hand-written routes (section 12) |
| packages/core/AGENTS.md | CRUD routes use `makeCrudRoute` with an indexer | Compliant | targets and categories, the subject list, services and pages; adding a subject and the reservation actions are hand-written routes over commands (section 12) |
| packages/core/AGENTS.md → API Routes; root AGENTS.md → Never | Custom write routes wire the mutation guard registry (`runRouteMutationGuards`); guards are never bypassed | Compliant | every hand-written write route gets its guards in the step that adds it, not in a later step (section 22) |
| packages/core/AGENTS.md | Schema snapshot in the same change as the migration | Compliant | constraints declared on entities so they reach the snapshot (section 7.1) |
| packages/core/AGENTS.md | Sensitive fields declared in encryption maps | Compliant in design | `defaultEncryptionMaps` covers target and all subject names, booking note, phase-2 override reason, phase-4 contact fields; scoped decrypting reads, hashed-token name search and no plaintext external projections (6, 7.1, 7.7, 13); confirmed-warning snapshots omit personal display fields |
| ↻ root AGENTS.md → Always; privacy coverage check (`requirePrivacyFile`, `requireRetentionPolicy`, no baseline) | Every new module ships `privacy.ts` and `data-exit.ts`; every table is claimed or exempted; every data class has a retention policy and identifier kinds | Compliant in design | two data classes, the exempt tables with reasons, `controller_managed` policies, the `bookings:retention-prune` schedule, `bookingsPrivacyHandler`, `data-exit.ts` with its test (sections 14, 22) |
| ↻ docs test `gdpr-subprocessors` | Every workspace package is listed as outbound or as not outbound | Compliant | `bookings` added to `gdpr-no-outbound-packages.json` in step 2 (section 22) |
| root AGENTS.md | Optimistic locking on every new user-editable entity | Compliant | `updated_at` on every user-editable table — not on the bookkeeping tables (idempotency keys, reported conflicts, scan state, pool cursors) or the replaced-whole lists (holidays, policy exceptions, source and provider settings), which nobody edits row by row (7) — `updatedAt` in list/detail/mutation responses and timeline bars; standard header and canonical 409, guarded command enforcement and per-record compound tokens (12, 13); entries in the editable-entities map and in `RECORD_LOCKS_DECISIONS` (section 22, step 2) |
| ↻ staff AGENTS.md | Core modules must not depend directly on `staff` entities, helpers or services; its entity classes are module-internal | **Decided by the maintainer, with a recorded tension** | no import from `staff`, enforced by an import-boundary test; `staff` is in `optionalRequires` and never in `requires`. The plugins read two `staff` entities through the query engine by string id, as the review of 17 December 2026 decided and as the visit example does; that depends on tables and columns the staff guide does not list as a public surface (sections 6, 25) |
| ↻ module-coupling check (`yarn check:module-coupling --fail`, CI) | Every reference to another module is declared; optional ones carry a label and a guard | Compliant | `requires` for `resources` and `planner`, `optionalRequires` for the soft ones, `isModuleEnabled('staff')` in the files that name `staff` features and paths, no new baseline entry (sections 5, 6, 22). The check does not see an entity id written as a string; the module check is there for run time as well |
| events AGENTS.md / browser stream | Browser events reach every user of the organization | Compliant | only `bookings.booking.changed` is marked for the browser, and it carries no names; screens refetch through checked routes (section 12) |
| notifications | Recipients scoped to the organization, not the tenant | Compliant | the existing `createForFeature`, always organization-restricted and always called with an explicit tenant and organization; no change to `notifications` (sections 12, 22) |
| repo checklist § indexes | Every query pattern names its index | Compliant | 7.6 |
| repo checklist § search | Every searchable entity has a search configuration | Compliant | 7.7 |
| packages/core/AGENTS.md → ACL Grant Sync | Features in `acl.ts` also in `setup.ts` defaults, sync command for existing tenants | Compliant | section 14 |
| .ai/docs/module-development.md | A new module adds an `error`-severity `om-ds/*` override in `eslint.ds.config.mjs` | Compliant | sections 14, 22 |
| ↻ BACKWARD_COMPATIBILITY.md §2, §3, §4, §9 | New exports and DI keys are additive; existing service interfaces are not changed | Compliant | `expandUnavailabilityWindows` and its types are a new file and a new import path in `planner`; `PlannerAvailabilityService` is not touched; `bookingsPrivacyHandler` is a new key of this module; no key is added to `staff` (sections 5, 14, 23) |
| ↻ BACKWARD_COMPATIBILITY.md §7; root AGENTS.md → Always ("Preserve behavior unless … a spec explicitly asks") | A stable API route keeps its URL and response fields; a change of behaviour needs a specification | Compliant | pull request 1b keeps the URL, the schema and — since #13068 on `main` — the values of `GET /api/staff/availability/windows`, pinned by route tests written before the change; whether 1b is sent is the first question of section 21 (sections 5, 22, 23, 25) |
| BACKWARD_COMPATIBILITY.md; UPGRADE_NOTES.md | Enabling steps for existing installations are documented | Compliant | a fragment under `upgrade-notes/unreleased/` (sections 22, 23). No deprecation applies: nothing is renamed or removed |
| ↻ root AGENTS.md → Ask First | Adding a production dependency needs approval | Approved by the maintainer's review | the `vis-timeline` tree, lazy and behind one adapter file, with the provisional 170 KB budget (section 11, decision 6 of section 21); its size is an estimate until step 9 builds the chunk |
| ↻ root AGENTS.md → Ask First | Changing public contracts and touching several modules needs a covering specification | Answered by the maintainer's review; approval of this version pending | the planner function, the `staff` reads and the move of `staff` onto the function are specified here as the review asked (decisions 1–5 of section 21). The review requested changes; this version is the answer and has not been approved yet |
| ↻ root AGENTS.md → Ask First | Changing branch or PR automation needs approval | Approved by the maintainer's review | entries in `.github/ci-scope.json` and the package preview workflow, and one step in `.github/workflows/ci.yml` (decision 9 of section 21) |
| ↻ root AGENTS.md → Never; planner and staff routes | Data of another module is shown under that module's own access rule | Compliant | no reason or note of a planner window is returned in phase 1 (decision 1c); listing `staff` or `resources` records requires that module's view feature; planner's windows, their dates and the notifications about them go only to a user with window access — `planner.view` and the registry's view feature next to `bookings.view`, the pair the visit example checks (`visitAvailability.ts:133`). Unlike the example, every write is checked against every window and a user without access is not refused for that; a collision is shown to them without dates, and what that still tells them is an accepted Low risk (sections 5, 6, 12, 25; P9 of section 21). Pending the maintainer: the reason of this module's own form, if kept as section 21 proposes, is shown under the same gate |
| ↻ root AGENTS.md → Never; enterprise contribution guard | A contribution from outside the core team does not change `packages/enterprise` | Compliant | nothing there changes, and the module imports nothing from it; the one enterprise test that reads other packages' snapshots is satisfied by column naming (sections 14, 22) |
| ↻ root AGENTS.md | Personal data and consents handled explicitly | Compliant in design | phase 1: export and anonymizing erasure for both kinds of subject (section 14). Phase 4: consents with their proof on the page request and cleared contact fields; its retention is re-read against the platform's retention contracts before that phase is specified (section 19) |
| platform convention (`catalog`, `customers`, … `extension-points.ts`) | Extension hosts declared with `defineModuleExtensionPoints` | Compliant | section 20 |
| packages/ui/AGENTS.md | Forms with `CrudForm`, lists with `DataTable` and stable table ids, guarded mutations elsewhere | Compliant | section 12 |
| packages/events/AGENTS.md | Cross-module side effects through events and subscribers | Compliant | notifications, payment completion (sections 12, 19) |
| core guard test for heavy libraries | Heavy libraries loaded lazily with an import-boundary test | Compliant | `vis-timeline` and every package of its tree (sections 11, 24) |
| root AGENTS.md | Never hard-code user-facing strings; translations in every locale the check requires | Compliant | each step ships the keys of its own screens (sections 14, 22) |
| root AGENTS.md → Documentation and Specifications | Integration tests ship in the same change as the feature | Compliant | each step ships its rows of section 13 (section 22) |

### Internal consistency check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Partial | phase 1: routes, inputs, the conflict object and error codes in section 12 match section 7, including the source and provider switches of 7.5; field-level zod schemas come with the code. Phases 2–4: routes named, shapes pending |
| API contracts match the screens | Pass for phase 1, with three points for design | the prototype's phase 1 screens are approved (section 21); the "in use" switches of sources and providers in the settings are new in this version and are not on the approved prototype, the prototype shows a reason on unavailability blocks that phase 1 no longer returns, and an erased name needs a placeholder — all three listed in section 21 for design's confirmation |
| The plan matches sections 5, 6, 12, 14 and 23 | Pass | step 1 is the two preparation pull requests, 1a and 1b; steps 2, 5 and 6 name the same surfaces as those sections; no step changes `notifications` or `customers` or adds anything to `staff` |
| Risks cover all write operations | Pass | section 25 |
| Commands defined for all mutations | Pass | every command id listed in section 12 — reservations, targets, subjects, categories, settings; phase 4 requests, services, pages |
| Cache strategy covers all read APIs | N/A | no cache; reads run on committed state by design (section 9) |

### Non-compliant and pending items

Nothing in the design of phase 1 is non-compliant. What is pending:

- **Approval of this version.** The review of #12970 requested changes. This version applies them;
  the reviewer has not seen it.
- **Rule**: preserve behaviour unless a specification asks for the change. **Source**: root
  AGENTS.md → Always; `BACKWARD_COMPATIBILITY.md` §7. **Gap**: preparation pull request 1b could change
  values a production route of `staff` returns, and the review says both "Option B in a small prep
  PR" and "keeps `staff` untouched in Phase 1". **Recommendation**: none needed for the values:
  since #13068 on `main`, 1b changes none we know of and pins them with route tests (section 5);
  the first question of section 21, answered A or B, decides only whether 1b is sent.
- **Rule**: other modules reach `staff` through its public surfaces. **Source**: `staff/AGENTS.md`.
  **Gap**: the plugins read two `staff` tables through the query engine, a path that guide does
  not list. **Recommendation**: none from us — the review decided it; we record that the guide and
  the decision differ, so that whoever maintains `staff` can add the two reads to its list of
  surfaces or say otherwise.
- **Rule**: API contracts match the approved screens. **Source**: the design approval of #11480.
  **Gap**: the settings screen gains two lists of switches that the approved prototype does not
  show; the prototype labels unavailability blocks and conflicts with a reason that phase 1 no
  longer returns; an erased name needs a placeholder wording. **Recommendation**: the points listed in
  section 21 — now also the refusal under Block, the reason of the module's own form and person
  targets linked to `customers` — go to design in the pull request (P7); the prototype is updated
  after design answers, before steps 4, 5 and 9.
- **Rule**: a spec covers one independently deployable capability, and API contracts are at schema
  level. **Source**: `om-spec-writing`. **Gap**: phases 2–4 are capabilities of their own with
  routes named and shapes pending. **Recommendation**: decision 13 of section 21 — each phase gets
  its own specification before its code.

### Verdict

Ready for the maintainer's second look. Every decision that held up phase 1 has an answer in the
review of 17 December 2026, and this version carries each of them. With this version approved,
pull request 1a and steps 2–13 can start; pull request 1b waits for the one-letter answer of
section 21, and the reason of the module's own form for the second question there. The document's status stays `Proposed` until the maintainers change it. Each
phase re-runs this report against its code.

### Addendum — 2026-12-18, the product decisions

The report above holds at `2982fa536a`. The product decisions of 18 December 2026 (section 21)
change four of its points:

- the row "Data of another module is shown under that module's own access rule" is now Compliant:
  planner's windows require `planner.view` (P9);
- the risk of a person target that no privacy request reaches narrows to Low: every person target
  is linked to `customers` (P10, sections 7.4, 14), and only a person typed as a target of kind
  `other` stays outside automated requests (section 25);
- refusal by an unavailability window under `reject` (P6) is a change of the design of section 9,
  with its own rows of section 13 and two risks of section 25;
- new pending items: the second question to the maintainer, on the reason of the module's own form
  (P3); the points for design, now asked in the pull request (P7); four points open with the owners
  (section 21): crews in phase 1 (P12), the two discrepancies of P11, the `kind` column of targets
  with phase 4's provisional target, and no refusal when the windows cannot be read.

**Rebased.** This version is rebased onto `main` at `4139028d1f` (18 December 2026). #13068 was read
in full: section 5's comparison with `staff` and the risk of section 25 on the `staff` calendar are
rewritten on it, and the row on stable routes above is Compliant. Of the other commits, only those
touching files this document cites were looked at: planner's editor and write commands (#13068
again: weekly editor writes anchored to the declared zone, a warning for an unresolvable zone),
`staff` time tracking (not cited) and one new entry, `storefront-ui`, in
`gdpr-no-outbound-packages.json`, whose shape is unchanged. The effect of #13068's editor anchoring
on P11 was checked after the audit: it changes how weekly rules are written and re-anchors no
stored row, so P11's conditions are unchanged (section 21).

### Addendum — 2026-12-21, the owners' answers

The owners answered the four points the addendum above left open, and confirmed window access
(P14–P18 of section 21, product decision of Marta, 21 December 2026). No point stays open with the
owners. What changes in this report:

- crews leave phase 1 and the MVP (P14): the `staff` plugin reads one `staff` table instead of two,
  and the risk of section 25 on `staff`'s tables narrows accordingly; the provider contract keeps
  crews possible later;
- the limit of the day-of-window rule is stated as twelve hours from the zone of the server that
  wrote the entry, with its effect under `reject` (P15, sections 8, 25);
- the `kind` column of targets is approved; phase 4's provisional target is a point for phase 4
  (P16, sections 7.4, 19);
- a write whose windows cannot be read is refused under `reject` with 503, as the visit example
  does, so the module no longer differs from the example on that point (P17, sections 5, 9, 12, 13,
  20); section 25 lowers the risk of the switches to Low and adds the risk of refusals while
  planner cannot be read;
- one more point for design: the "Team" kind on screens 2 and 9–12 is out of phase 1 (section 21).

Pending items are those above less the owners' points: the two questions to the maintainer and the
points for design.

## Changelog

### 2026-12-21 — version 4.7
- Record the product owner's answers to the points version 4.6 left open, as P14–P18 of section
  21, source "product decision (Marta, 2026-12-21)"; the list of points open with the owners is
  closed.
- Crews are out of phase 1 and the MVP: the `staff_teams` provider and the "Team" kind are removed
  from phase 1, the `staff` plugin reads one table, and the provider contract and the subject's
  kind stay open for crews later, a roadmap note with P12 (3, 4, 5, 6, 7.3, 13, 21, 22, 23, 25).
- The limit of the day-of-window rule is twelve hours from the zone of the server that wrote the
  entry; under `reject` a shifted block can refuse a write on the neighbouring day (8, 13, 21, 25).
- The `kind` column of targets is approved; the provisional target of phase 4 is a point for phase
  4 (7.4, 19, 21).
- A write whose windows cannot be read is refused under `reject` with 503 `unavailability_unknown`,
  as the visit example does, and passes with an `unknown` conflict under `advisory`; switching the
  `unavailability` source off means nothing is checked; the risk of the switches is lowered to Low
  and a risk of refusals while planner cannot be read is added (5, 9, 12, 13, 14, 19, 20, 25).
- Window access, `planner.view` with the registry's view feature next to `bookings.view`, is
  confirmed (5, 21).
- One more point for design, crews out of phase 1 on screens 2 and 9–12; an addendum to section 26.
- After the fourth pass of the audit (go): a write that meets a known window and an unreadable one
  fails with 503 under `reject`; the logging line of `bookings.planner_unreadable` agrees with the
  refusal; the `confirm` mode with unreadable windows is left to phase 2; the design point quotes the
  screens' descriptions that name teams, and screens 2 and 9–12 are counted the same everywhere; the
  bound is twelve hours or more ahead of the writer's zone, or more than twelve hours behind it
  (8, 9, 13, 14, 21, 25, 26).

### 2026-12-18 — version 4.6
- Record the owners' product decisions of 18 December 2026 on the questions version 4.5 left open,
  as P1–P13 of section 21, source "product decision (Marta, Artur)".
- Unavailability under `reject` refuses the write for the time it adds, as the approved prototype
  shows; repairs pass, a window written in planner is reported, never refused (9, 10, 12, 13, 20,
  25).
- Planner's windows, and the "hide unavailable" filter, only for a user with `planner.view` next to
  `bookings.view` (5, 10, 12, 13, 26).
- A window reads "Unavailable"; the reason picked in the module's own form is to be shown, which
  becomes the second question to the maintainer, with a copy of its own as the proposal (10, 20,
  21).
- A person target is always linked to a person in `customers`; new column `kind` on targets, new
  error `customer_required`; a public request cannot be confirmed unlinked; the risk on unlinked
  targets narrows to a person typed as `other`, Low (4, 7.4, 12, 13, 14, 19, 25).
- "Removed person" replaces an erased name (14).
- The preparation is two pull requests, 1a and 1b (5, 22, 23, 25).
- Closed: the first delivery is phase 1; the eleven-hour limit is documented, with the owner's
  reasoning and two points left with the owners; a crew's unavailability is a roadmap note; the
  settings switches stay on the screen; design points go to design in the pull request (21).
- Rebased onto `main` at `4139028d1f`. #13068 already made the change of values version 4.5
  attributed to pull request 1b, so 1b is a refactor that pins today's values; section 5's
  comparison with `staff`, the risk of section 25 (now Low) and rows of 13, 21, 22, 23 and 26 are
  rewritten on it. The status stays `Proposed`.
- After the independent audit of the same day: window access adds the registry's view feature, as
  the visit example checks, and the differences from the example are stated; section 8's sentence
  on one-off rules follows #13068; the function's contract fixes the zone fallback, what one-off
  means and the reuse of planner's parser, with four more test cases; collisions carry no dates and
  send no notification to a user without window access; an unreadable window gives an `unknown`
  conflict in the write's answer, and switching a provider or the source off is a risk with a
  warning on the settings screen; the stricter mode covers windows; the risk on a person typed as
  `other` is kept as Low and a deleted person blocks new reservations; the label question states
  its checks and clean-up; one-or-two preparation pull requests and the open points made
  consistent (5, 6, 7.4, 8, 9, 10, 12, 13, 20, 21, 22, 23, 25, 26).
- After the re-check of the same audit: a `FREQ=WEEKLY;COUNT=1` rule gives its single occurrence in
  the tests of 1a and 1b; step 1 lists the helper exports; the target's link stores the customer
  entity id, matched on `entityId`, and the undo of a delete makes the target bookable again; one
  line reference and indentation corrected (7.4, 12, 13, 21, 22, 23).

### Review — 2026-12-18, version 4.6
- **Reviewer**: independent pre-implementation audit, third pass, done without the discussion
  behind this version and kept outside this pull request: no-go on
  two misdescriptions of the code (C1, C2), conditional after them and the consistency fixes;
  the claim that 1b changes no value holds with the contract of I1. All findings are applied in
  this version; the open ones are in section 21.
- **Security**: Planner's windows follow planner's view feature and the registry's. A collision with a
  window tells a user without them only that the participant is unavailable in part of the
  reservation, without dates, and sends them no notification.
- **Risks**: New — a window written during a write does not refuse it; a user who cannot see a
  window is refused by it; switching a provider or the unavailability source off ends refusals.
  Narrowed to Low — a person typed as a target of kind `other` is unreachable by a privacy request.
- **Verdict**: Two questions to the maintainer, design points for the pull request, four points
  open with the owners (section 21). Ready for the maintainer once the owners have seen the four
  points; nothing in them blocks pull request 1a.

### 2026-12-17 — version 4.5
- Apply the maintainer's review of the update below (pkarw, review of #12970, changes requested),
  on `main` at `2982fa536a`. Each statement about code was checked there before the text changed.
- `planner`: a pure function `expandUnavailabilityWindows` in `planner/lib/` replaces the proposed
  `getUnavailabilityWindows` method; the availability service keeps no database access. The
  condition the review set for keeping the method — that a read under advisory locks cannot use
  the query engine — was checked and does not hold: an engine built on the transaction's entity
  manager reads in that transaction, and the visit example on `main` already reads planner's
  rules that way (5, 13, 22, 23).
- An unavailability window is returned with its dates only; no reason in phase 1. The subsection
  "Who sees a window's reason" and its permission gate are removed (5, 10, 12, 13).
- `staff`: the directory service and its four methods are removed, together with every condition
  on #4350. The `staff` and `staff_teams` plugins read `staff:staff_team_member` and
  `staff:staff_team` through the query engine, behind a module check and `staff.view`, build card
  links themselves and import nothing from `staff`. Phase 3 reads team roles the same way; the
  claim that the engine cannot filter a role list is corrected (5, 6, 15, 16, 17, 22, 23, 25).
- One calculation of a person's unavailability: `staff` moves its one-off expansion to planner's
  function in a preparation pull request. What that changes on
  `GET /api/staff/availability/windows` is written out, with the tests it needs. The review also
  says `staff` stays untouched in phase 1, so one A/B question goes back to the maintainer (5, 13,
  21, 22, 23, 25).
- The built-in provider plugins use the same public contract as third-party ones. An organization
  can switch single occupancy sources and providers off in its settings — a new column and a new
  table, `bookings_provider_settings` — and the factory takes `disabledSourceIds`; no new override
  domain (6, 7.5, 12, 13, 20, 23).
- Privacy after #12643: `privacy.ts` with two data classes (`customers:person`,
  `staff:team_member`), `bookingsPrivacyHandler` exporting and anonymizing, a retention policy on
  each class, the operational retention schedule `bookings:retention-prune` for idempotency keys in
  place of the hourly tick, `data-exit.ts` with its test, and the package in
  `gdpr-no-outbound-packages.json`. The retention paragraph of phase 4 is aligned with the
  platform's contracts (4, 5, 7.6, 13, 14, 19, 22, 23).
- Section 21 lists three places where the review's changes meet the prototype approved in #11480
  — the label of an unavailability block, the settings switches, the placeholder of an erased
  name — for design's confirmation; the prototype is not changed.
- Section 21 records the review's answers to decisions 1a–10, 12, 15 and 16, keeps 11, 13 and 14
  open, and leaves two questions with the proposal's owner; the third, on the reason of a window,
  is closed by the review. New compliance report (26).
- Scope, the data model apart from the two settings tables, the reservation API and the scope of
  phases 2–4 are unchanged. The status stays `Proposed`. No runtime implementation.

### Review — 2026-12-17, version 4.5
- **Reviewer**: Agent, with a fresh-context review of scope cohesion and of the changed sections.
- **Security**: No reason or note of an unavailability window leaves the module. Reads of `staff`
  and `resources` records for a user require that module's view feature and are scoped by tenant
  and organization; three system reads return only what the module already shows. Personal data of
  phase 1 has an export and an anonymizing erasure for both kinds of subject.
- **Performance**: Planner's rules are read in pages of 100 instead of one statement; inside a
  write the read uses the transaction's connection, so no second one is held under the locks.
- **Cache**: Unchanged; no cache.
- **Commands**: Unchanged. The privacy handler writes with the entity manager, not through
  commands, because commands refuse writes on closed reservations and keep undo snapshots (14).
- **Risks**: New — pull request 1b changes the `staff` calendar by accident (Low since #13068); `staff` changes
  a table or column the plugins read; paged reads under the locks. Removed — two calculations of a
  person's unavailability, unless the maintainer answers B (25).
- **Verdict**: Ready for the maintainer's second look; one A/B question open (section 21).

### 2026-12-17
- Version 4.4. Bring the document in line with `main` (`146e75f63f`) so that phase 1 can be decided. Six
  statements no longer matched the code and are corrected, with their consequences in the plan:
  PR #5868 was closed and its successor #8110 is merged (8, 25); planner's availability service has
  a production caller in `staff` (5, 23); `notifications` already reaches every holder of a feature
  in an organization, so step 8 no longer changes it (12, 22, 23); `customers` already declares
  `detail:customers.person:tabs`, so step 11 changes no file of it (7.4, 22, 23); `@date-fns/tz`
  is already a dependency of `core` and `ui` (8); the editable-entities guard and the record-locks
  audit already reach modules outside `packages/core` (14, 22).
- Specify the planner read method as a proposal: `getUnavailabilityWindows`, its signature and
  database access, the behaviour for rules written before #8110, and its relation to the
  calculation `staff` already has, with two options (5). Replace the precedence rule "the subject's
  own rules when it has any": an approved leave or a rule from the module's own form would have
  switched the schedule off. The proposed rule is the one `staff` uses (5, 13).
- Specify the `staff` directory service as a proposal: the key `staffMemberDirectory`, four
  optional read methods, and who delivers the base contract of
  `2026-07-15-staff-member-directory.md`, with two options (6, 23).
- Rewrite the `vis-timeline` subsection as a dependency request: the whole peer-dependency tree
  with versions, licences and lockfile status, the measured size, the alternative, and the
  consequence of a refusal (11). The chunk budget moves from 150 KB to 170 KB gzipped, because the
  library's standalone build measures about 161 KB (11, 24).
- Rework the phase 1 plan: guards, translations and tests ship with each step instead of in steps
  12 and 13; step 2 lists `privacy.ts`, the `RECORD_LOCKS_DECISIONS` entries and every file outside
  the package that the build and CI need; nothing under `packages/enterprise` changes; the scan
  calls `createForFeature` with an explicit organization (12, 22).
- Reorganise the open questions into what the repository has answered, sixteen decisions for the
  maintainers — each with a proposal, an alternative and the step it holds up — and two questions
  left to the proposal's owner (21). New compliance report (26). Add the row for this
  specification to `.ai/specs/README.md`.
- Scope, data model, API contracts and phases 2–4 are unchanged. The status stays `Proposed`. No
  runtime implementation.
- Corrections after a second, independent pre-implementation audit of this update, the same day.
  Each was checked against `main` before the text changed:
  - #6688 is on `main`, not on `develop` (1, 20). "One store of occupancy" is narrowed to the
    subjects the module reserves, so that section 1, decision 16 and the risk "Two occupancy
    engines" say the same thing; the risk now names #11503 (1, 21, 25).
  - The cross-check test between the planner method and `staff` moves to core, to
    `staff/lib/__tests__`: it could not be built in this package. It compares windows, and the
    text states how the fixtures of the two sides differ, including leaves (5, 13, 21, 22, 25).
  - The `vis-timeline` sizes are marked as an estimate and the method is written down — tarball,
    file, compression, date; the 170 KB budget is provisional until step 9 builds the chunk.
    `react-big-schedule` 10.2.1 was read from the registry: it does not depend on `antd`, and its
    tree is about the size of the requested one, not smaller (11, 21, 24, 25).
  - The module skeleton adds a real-Postgres step to `.github/workflows/ci.yml`, and four more
    files are listed with the reason the module needs no entry in them (21, 22).
  - New fact from `main`: the module-coupling check requires every referenced module to be
    declared, so the optional modules are listed in `optionalRequires` instead of "never
    declared" (5, 22, 26).
  - Decision 1 is split into three answers. Who sees an unavailability reason is written as a
    proposal with three alternatives and is marked as not settled wherever it appears; the
    `staff` calendar's stricter rule for leaves is stated (5, 12, 13, 21, 26).
  - Decision 5 quotes the two conditions of #4350 and names who opened it; option A of the staff
    directory waits for both (6, 21). Decision 15 becomes a choice between two options with an
    owner and a phase, and names the example's mirror in the application template (21).
  - The subject provider registry gets its names; it has no DI key (6, 23).

### Review — 2026-12-17
- **Reviewer**: Agent, with a fresh-context review of scope cohesion and of the changed sections.
- **Security**: No new sensitive field. The planner read method returns a rule's reason and no
  note. HR leaves copy their reason onto planner rules, so who sees that reason matters: the
  proposal is holders of `planner.view`, planner's own rule, which is looser than the `staff`
  calendar's rule for a leave (`staff.leave_requests.manage`). It is open — decision 1c of
  section 21 and a question to the proposal's owner. The staff directory methods are scoped by tenant and
  organization and leave authorization to the consumer, which checks `staff.view`.
- **Performance**: The planner read method is one statement per 500 subjects; the directory lookups
  one per 500 ids; lists are paged at no more than 100.
- **Cache**: Unchanged; no cache.
- **Commands**: Unchanged; guards now ship with each hand-written route.
- **Risks**: Two calculations of a person's unavailability are named and bounded by a cross-check
  test in core (5); the timeline chunk is estimated above the earlier budget, and the corrected
  budget is provisional until the screen is built (11, 24).
- **Second pass**: an independent pre-implementation audit of this update returned a conditional
  verdict with seven errors; all seven are corrected in the entry above.
- **Verdict**: Needs maintainer decisions (section 21) before implementation; no revision of the
  design is outstanding.

### 2026-12-16
- Move the planned module from `packages/core/src/modules/bookings` to its own package,
  `packages/bookings` (`@open-mercato/bookings`), following the merged core modularization
  specification (`.ai/specs/2026-11-15-modularize-core-business-modules.md`, #9678), which makes
  `packages/core` the platform kernel. Updated the location (14), the import examples (16, 20),
  the dependency note on `resources` and `planner` moving to their own packages (5), the module
  skeleton step (22) and the open questions (21). Extending the editable-entities guard and the
  record-locks audit beyond `packages/core` becomes required. Scope, behavior, data, APIs and
  required/optional dependencies are unchanged.

### 2026-11-05
- Repair prototype navigation across phase filters and Presentation toolbar links; add loading,
  empty and retryable failed-read states to Categories and Booking pages, with isolated browser
  regressions. The proposal and implementation contracts remain unchanged.

### 2026-11-01
- Update the prototype after the first design review: grouped menu, single-column settings, one
  conflict signal, the card as a side panel, a Place dialog for unplaced reservations, filters and
  row menus on the lists, the New category and New page forms, and Calendar as a view of the
  timeline page in place of the hourly scale (screen 19 removed; §11 still lists both, to be
  confirmed). After the specification review of #8250: the phase filter hides later-phase controls,
  the viewer gets a permission-aware shell, and the timeline and lists show loading, empty and
  failed-read states. The specification itself is unchanged.

### 2026-10-30
- Add the interactive prototype `.ai/prototypes/bookings-module/`: 25 screens covering the user
  stories of phases 1–4, each tagged with its phase, with the states the stories require. It is
  the mockup set section 21 asks design to accept before implementation; the specification itself
  is unchanged.

### 2026-10-27
- Version 4.3: carry forward against `main` with the original proposal's authorship preserved.
  Resolve review findings on copied-name and free-text encryption, identifier-only confirmed
  warnings, hashed-token name search, existing encrypted-field sort/paging and plaintext-index
  boundaries (6, 7, 9, 13).
- Specify the existing optimistic-lock header, canonical 409 body, guarded command path,
  timeline versions, per-record compound tokens and settings-list concurrency tests (12, 13).
- Ground planner recurrence in its existing `respectTimezone` / weekly-template options while
  preserving legacy defaults; acknowledge the independent transaction of the shared advisory-lock
  helper and retain same-transaction ordered booking locks (5, 8, 9, 18, 21, 23).
- Clarify later phases as a roadmap with implementation gates, and record that the customer tab
  is an existing protected contract (4, 7, 23). No runtime implementation or new dependency.

### Review — 2026-10-27
- **Reviewer**: Agent, with independent full-document, current-contract and fresh-context scope reviews.
- **Security**: Encryption inventory and plaintext search boundaries corrected; runtime verification
  is required by section 13 when implementation ships.
- **Performance**: Existing bounded-query, bulk-read and frontend-budget requirements retained.
- **Cache**: Committed-state reads retained; no new cache.
- **Commands**: Same-transaction locks and guarded optimistic-lock contracts specified.
- **Risks**: Existing retention, external-calendar outage/race and undo requirements retained.
- **Verdict**: Proposed design for review; applicable maintainer decisions and phase-specific
  contracts/mockups remain required before implementation.

### 2026-10-21
- Version 4.2, answering the review of 21 October. Availability as one answer built from the
  module's reservations and replaceable occupancy sources, with `warning` and `blocking` severity,
  an organization setting, overrides through `overrides.di` in `modules.ts`, an example and tests
  (sections 9, 12, 13, 17, 20, 23, 25). An external calendar module walked through on public
  contracts only (20). Several service lines in one reservation (16). Services defined in code and
  seeded idempotently (16). The calendar view on the shared `ui` schedule view, the `customers`
  calendar checked, `vis-timeline` kept and compared with four alternatives (11). Section 21 lists
  the changes.

### 2026-10-14
- Version 4.1, answering the review of 8 October: a soft-deleted provisional target loses the
  customer's name; clearing a request's contact fields after the retention runs as a delayed job,
  with the tick as a safety net; audit entries, notifications and events of a request carry
  identifiers only; reservation and target events carry the target's id, not its name; a new log
  code, a new risk and an extended test (sections 5, 12, 13, 19, 22, 25, 26). Idempotency keys
  expire on lookup and are deleted on insert and on the hourly tick; the retention claim and the
  test match (sections 4, 5, 7.6, 13). Section 21 lists the changes.

### 2026-10-07
- Version 4, answering the core maintainers' comment of 2 October: the module moves to the core
  repository and covers the whole booking domain in four phases, with user stories (sections 4,
  14). Soft dependencies on `staff` and `scheduler` (5, 6); three time zones (8); new tables (7);
  the `confirm` mode, locks on every occupancy write and recorded reported conflicts (9); phase 1
  API contracts, events and permissions (12). New sections: services (16), pools (17), time (18),
  public booking pages (19), extension points (20), implementation plan (22), migration and
  backward compatibility (23), frontend architecture contract (24), risks (25), compliance report
  (26). "What changed" is section 21. Section numbers in the entries below refer to version 3.

### 2026-09-16
- Version 3.2, answering the comment of 12 September: the module identifier is `bookings` —
  tables, events, permissions, notification types, queue and service renamed, the document
  keeps the word reservation (note under the TLDR, sections 7, 12). Participants are a list in
  the model, the engine and the API from the first version, the screen writes one (sections 4,
  7.2, 11, 12, 13). `no_show` is a third closed status (sections 4, 7.1, 9, 12). Timeline
  filters "only conflicts" and "hide unavailable" (sections 12, 13). Every returned conflict
  carries its kind and the other side (sections 12, 13). Conflict and coverage gap
  notifications are removed when what they reported is gone — the earlier "not retracted"
  rested on the belief that this needs a table of reported facts, and it does not (sections 9,
  12, 13).

### 2026-09-07
- Version 3.1, answering the review of 4 September: the built-in plugins read their registries
  through the query engine (section 6, 15); the day of an all-day planner window is read from its
  middle in the company's zone, windows with hours block every day they touch (section 8);
  one-off rules are expanded as start plus duration, without the UTC-day snap (section 5);
  settings have defaults in memory and a row on first save or tenant setup (section 7.5, 14); the
  reject-mode check is a phase inside the write command's transaction (section 9); the scan keeps
  a per-organization watermark and is registered with a fixed identifier (section 9); the guard
  tests are named with rewrites marked and the two inaccurate repository claims are removed
  (section 14); unique index on participants, one-year cap on the occupancy service, conflict
  notifications are not retracted, nine events, test rows for the occupancy service and undo.
- Same day, second pass: the scan reports only conflicts new since the watermark and looks ninety
  days ahead, so a dismissed notification stays dismissed (section 9, 12); notification
  recipients named (section 12); the read method takes tenant, organization and range (section
  5); a disabled provider marks its rows as "unavailability unknown" (section 6); the error after
  a failed second write carries the created record's identifier (section 6); status changes
  other than cancel ride `.updated` (section 12); the locale list corrected to this
  repository's check (section 14); `requires` described as a generator check, not as enabling
  (section 5, 14); open questions listed (section 16).

### 2026-09-04
- Version 3, a full rewrite answering the review of 26 August: people as subjects, own subject
  list with provider plugins, participants table, conflict policy as data with per-category
  exceptions, detection in the write response plus a daily reconciliation scan, permanent
  targets, the read method added to planner, module-prefixed table names, official module. The
  delta is described in section 16.

### 2026-08-10
- Initial specification, submitted as PR #33.
