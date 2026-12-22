# Bookings Module interactive backend prototype

This directory contains a static, pre-implementation prototype derived from `.ai/specs/2026-08-10-bookings-module.md`.

## Review

Open `index.html` directly, or serve this directory on localhost when browser automation requires HTTP:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
```

Keep the server attached to the current terminal session and stop it immediately after review.

The toolbar supports click-through, presentation, and comment modes. Comments are not live collaboration: they remain in this browser until a reviewer chooses **Export for repository**, replaces `comments.js`, and commits the result. The operation-log format preserves independent replies and deletion tombstones when reviewers merge exports.

## Limitations

- The HTML illustrates flow and layout; it is not production implementation.
- Icons use an embedded SVG sprite instead of `lucide-react`.
- Text is hardcoded instead of translated through `useT()`.
- Sample records must remain synthetic and fictional.
- `tokens.css` is generated. Refresh it with the skill's `sync-tokens.mjs` script rather than editing it.
- The backend shell (sidebar, top bar, footer) is rendered by one inline script from each frame's `data-shell`, `data-nav` and `data-crumbs`, so all 24 screens share one navigation. It runs before `prototype.js`, so comment anchors stay stable.
- Screen 24 (public booking page) has no backend shell. `om-mockup-prototype` has no pattern for public pages, so its layout is illustrative only.

## Changes after the first design review (2026-11-01)

- Presentation mode: toolbar links switch screens, and the screen title with its state switch stays visible.
- Targets and Booking pages were greyed out in every state: the backdrop of a hidden drawer showed. Fixed for all screens.
- Settings (1): one column, sections numbered in the order they unlock.
- Timeline (2): a conflict is marked once (icon and red edge); Calendar is a view switch on the page and replaces the hourly scale (former screen 19, removed). §11 of the specification has both, to be confirmed.
- Menu: "Bookings" (Timeline, All bookings), "Bookings setup" (Subjects, Targets, Categories, Booking pages), "Settings".
- Edit mode (3): how-to note, resize handles on bar edges; while dragging, the bar shows its new dates and duration.
- Card (5): a side panel next to the timeline instead of a drawer over it.
- Unplaced (6): Place… button with a dialog, next to drag and drop.
- All bookings (8): renamed from Bookings; filters and the row menu shown.
- Subjects (9–11): filters; the kind buttons switch the add form's fields; Add existing explains what it is for.
- Targets (13): filters and the row menu.
- Categories (12): New category dialog.
- Booking pages (23): New page and Created states.

Screen numbers are kept, so comments and references stay valid; 19 is unused. The hour scale that screen 19 once held is now the Day view of screen 18.

## Changes after the specification review of #8250 (2026-11-01)

- Phase filter: with a phase selected, controls and menu items of later phases are hidden inside the screens (for example the Calendar switch on screen 2 and Booking pages in the menu at phase 1), so no link leads to a filtered-out screen.
- Viewer (15): the shell follows the user's features. The menu shows only Timeline and All bookings, and the bell has no bookings notifications.
- Loading, empty and failed-read states on Timeline (2), All bookings (8), Subjects (9) and Targets (13), drawn after `LoadingMessage`, `ErrorMessage` and the `DataTable` loading, error and empty rows. Every failed read offers Try again.

## Changes after the re-review (2026-11-05)

- Following any screen link, including Back and keyboard navigation, resets Phase to All when its destination would otherwise be hidden. Changing phase in Presentation keeps a screen from that phase visible.
- Toolbar screen links now use the prototype navigation engine in Presentation, Clickable and Comment modes. These navigation hooks are local changes to `prototype.js`; the rest of its comment/export behavior is retained.
- Categories (12) and Booking pages (23) now offer Loading, Empty and Failed to load states. Empty states offer creation; failed reads retry into the loaded list.
- Run the isolated browser regressions from the repository root with `node --test .ai/prototypes/bookings-module/prototype.test.mjs`. They use the repository's existing Playwright/Chromium installation, serve only these static assets on an owned loopback port, and close their browser and server afterward.

## Changes after the UI/UX review of 2026-11-05

Grouped the way the review was answered, not by file. The plan behind these is the UI/UX iteration plan of 2026-11-06.

**A booking keeps its identity.** Edit on the booking card now opens that booking, in the edit state of screen 4, instead of a blank create form for a different site. Every offered time on First free dates (22) opens the visit at that time, not one fixed time. The blocked refusal on screen 4 describes the booking actually in the form.

**One name.** The record is a booking on every screen and in every phase. Reservation, visit and request as names for the record are gone; request survives only where it means a booking that is not confirmed yet.

**Making a booking (4).** Expected start became Needed by, filled from Start and folded away until someone changes it. The resource field is the searchable picker from the Place dialog, free ones first, busy ones showing when they are taken. A new state, "New, from the job", shows the path for someone who knows the work but not the machine or the day. Under Block the message sits on the field, Save is off, nothing typed is lost, and a button opens the schedule filtered to that category and window; picking a gap there comes back into the form.

**The dispatcher's day (3).** A drag on the normal timeline starts the draft itself, and the page then says there are unsaved changes. The week picker, the filters and the Unplaced list stay in edit mode. New states for moving without a mouse (Enter on a focused bar opens Move or resize, which adds to the draft) and for a bar somebody else changed while you held it. After a partial save the count, the markings and the Undo text all tell the truth.

**Reading the schedule (2, 3, 5, 8).** All bookings splits lifecycle status from warnings, so a booking can be planned and in conflict at once. Bars lead with the work rather than the ID and are reachable by keyboard. The schedule stops shrinking at a readable width and scrolls sideways with the resource column held in place; side panels wait for 1280 px before taking a column. Unavailability is neutral in both themes instead of turning red-brown in the dark.

**The public request (24, 25).** The details step keeps the summary of service, time and price, offers Change and Back, moves the step indicator, and its button says it sends a request. A second day is offered. Consent starts unticked and links to the policy. Decline asks once before it e-mails anyone, with an optional message.

Screen 4 is now "Booking form" and covers both new and edit. Screen numbers are unchanged, so the review's references still hold.

## Changes after the UI/UX review of 2026-11-10

- One business instead of two. Everything is now Willow Lane Vets: vets, nurses, consulting
  rooms, theatres, imaging and boarding pens as subjects; owners as targets, with an
  organisation in the customer field when there is one; the animal as a field on the
  booking. Bars read "Luna, Kowalski" so a vet knows which animal is coming in.
- Subject kind (4) is now the same control as Target: a box you type into, the whole list
  underneath, a count at the foot. The clinic keeps 24 kinds in four groups, which a row of
  chips could not hold. Choosing a kind narrows the Subject list, and that list is empty
  until a kind is chosen. On Save for later the controls are the placing ones, with naming a
  specific vet, room or pen made optional.
- Half days are out of the whole prototype. One column per day, durations in whole days.
- One "today" everywhere: Friday 6 November 2026. The staff timeline shows Wed 4 to
  Tue 10 Nov, the day board and the public page's first week sit inside or just after
  it, and the waiting jobs are overdue by a day, due in three working days and due in
  twelve. Before this the staff screens were in late October while the public page
  offered November, so clicking between them looked like a two week jump.
- The six "Place…" buttons on the Unplaced panels of (2) and (3) now open the placement
  dialog, as the three on (6) already did.
- The public page (24) holds three weeks. The arrows and Today move between them with real
  slots drawn, and the arrows disable at either end.
- Hours. A booking in minutes on the week timeline (2) is a narrow bar at its hour, a
  quarter of a column wide, labelled with the time; four or more in one day and one row
  become a summary giving the count and the span. Both open the day in detail.
- Calendar (18) gains its Day view: the clinic's whole day, hours down the left and one
  column per vet, room and pen, on a 15 minute grid. A booking in days is a strip across
  the top of its column with the hour rows below left clear. Month and Agenda stay drawn
  and switched off.
- Working hours live on each subject, set on (9) and (10), and the bookings module keeps
  none of its own. They shade the day board. This follows the specification, so nothing
  there needs correcting. A Working hours section in Bookings settings was built on
  2026-11-10 and dropped the same day, once the calendar view made it change little.
- A break is unavailability with a reason and a time range, added to (7), drawn on the day
  board in the same shading as leave. Reasons come from the dictionary, with Break added.
- The awaiting request runs end to end: the owner books on (24), it holds its slot dashed on
  the day board (18), it reaches the bell on (14), and staff confirm or decline on (25) with
  an e-mail to the owner either way.

## How to read it

- Every screen carries its phase. Phase 1 is the first delivery; phases 2–4 are the roadmap of the specification. The **Phase** filter in the toolbar shows one phase at a time and hides what later phases add to the screens.
- A **State** switch under a screen title shows the states its user stories require: first run, refusal, conflict, empty, and so on.
- References under each title point to sections (`§`) and user stories (`US-`) of the specification.

## Screens

| # | Screen | Phase | Stories |
|---|---|---|---|
| 1 | Bookings settings | 1 | US-A1, US-A2, US-A3 |
| 2 | Timeline | 1 | US-D1, US-D2 |
| 3 | Timeline — edit mode | 1 | US-C2 |
| 4 | New booking | 1 | US-C1 |
| 5 | Booking card (side panel) | 1 | US-C6, US-C5, US-C3 |
| 6 | Unplaced list — place by drag | 1 | US-D3, US-C4 |
| 7 | Inspection or breakdown | 1 | US-C7 |
| 8 | All bookings | 1 | §20 tables |
| 9 | Subjects | 1 | US-B5, US-B3 |
| 10 | Add a new subject | 1 | US-B1 |
| 11 | Add existing subjects | 1 | US-B2 |
| 12 | Categories | 1 | US-B3 |
| 13 | Targets | 1 | US-B4 |
| 14 | Notifications | 1 | US-D4 |
| 15 | Timeline — viewer | 1 | US-D5 |
| 16 | Booking in minutes with a second participant | 2 | US-F1, US-F2, US-F5 |
| 17 | Confirm warnings | 2 | US-F4 |
| 18 | Calendar view — Day (the clinic day board) and Week | 2 | US-F3, §11, §18 |
| 20 | Catalog product — Booking section | 3 | US-G1, US-G4 |
| 21 | Hourly booking with named subjects (phase 2), services and pools (phase 3) | 2, 3 | US-F1, US-F5, US-G5, US-G2 |
| 22 | First free dates | 3 | US-G3 |
| 23 | Booking pages | 4 | US-H1 |
| 24 | Public booking page | 4 | US-H2, US-H4 |
| 25 | Confirm or decline a request | 4 | US-H3 |

Not drawn, because they have no screen: US-E1 and US-E2 (extension points and the occupancy service), US-G6 (services defined in code) and the e-mail of US-H4.

## Assumptions not in the specification

- Menu placement: a "Bookings" group (Timeline, All bookings), a "Bookings setup" group (Subjects, Targets, Categories, Booking pages) and "Bookings settings" under Settings. Calendar is a view switch on the Timeline page, not a menu item.
- Sample domain: one veterinary clinic, Willow Lane Vets, across all four phases. It was two businesses until 2026-11-10, a plant hire yard on the dispatcher screens and a dental practice on the service and public screens; a clinic was chosen because both units are plainly real there, a dog boarded for five days and a fifteen minute consultation, and they share one timeline.
- The Unplaced list sits next to the timeline as a side panel.

## Clicking through it

The file opens in the app view: one screen at a time, without the review headings and
behaviour notes, so it reads as software rather than as a document. The **Presentation**
button in the toolbar switches back to the scrolling review view, where the notes and the
comment pins live. A `#s5` style link in the address opens that screen directly, whether
the page is loading or already open.

No button inside a screen is dead. Every one of them either does something or is switched
off with a reason you can read by pointing at it.

What a click does:

- The five review scenarios run end to end. Settings save and unlock, a booking is created
  and lands on its card, an existing one is edited and saved or discarded, a conflict goes
  through Confirm warnings, a draft on the timeline saves and reports the one refused
  change, and a public request is sent and then confirmed or declined.
- In edit mode, tabbing to the changed BK-1038 bar and pressing Enter opens Move or
  resize. Only that bar opens it, because the form is written for that booking.
- Filter tabs really filter. All bookings, Subjects and Targets hide the rows that do not
  match, Targets combines its two filter groups, and a filter that matches nothing shows a
  row saying so with a Clear filters button.
- Rows really go. The bin and the x remove the row they sit in, on holidays, conflict
  policy exceptions, categories, participants and visit lines. Deleting Operators is
  refused instead, because two subjects use it.
- Add holiday, Add exception, Add participant and Add requirement really add a row. Import
  a year opens a box for the country and the year and fills the holiday table.
- The booking card moves through its statuses: Complete, No-show, Reopen and Cancel each
  change the card, and Unplace puts the booking back among the unplaced ones.
- Picking a time on a visit changes the window in the footer, and dropping a service line
  recalculates the duration, the price and the end time. On the public page, picking a slot
  changes the slot shown in the summary.
- Switches and tick boxes flip. Free weekdays, the conflict mode, the view tabs and the
  slot buttons all keep the choice you make.
- Copy link reports that the link was copied. The Save buttons in settings and on the
  catalog product report what they saved, because those screens stay where they are.

A control that cannot answer honestly is switched off and says why when you point at it.
There are 18 of them: the row menu on Subjects, Day and Month and Agenda in the calendar,
changing the picked person on a visit, the two Staff tabs on Add existing subjects, the
new-target form, the day steppers on the public page, and Confirm warnings in the conflict
policy, which is a later phase.

The week picker, the filters and the Unplaced tab on the schedule are deliberately NOT
switched off, in either normal or edit mode, because the review asked for them to stay
reachable while a draft is open. Clicking one says that the draft is kept and that the
prototype holds a single week.

The state switcher stays visible in the app view, because some states cannot be reached by
clicking: loading, failed to load, a list that changed under you, and the role and phase
variants.

These screens are reachable only from the screen list in the toolbar, because the prototype
does not draw where they are entered from: Timeline for a viewer (a role variant), Booking
in minutes, Catalog product, and Confirm or decline a request. The last one needs a queue or
a notification for incoming requests, which the specification does not describe.

### The schedule can be dragged

A bar in edit mode can be picked up by its middle and moved to another day or another
subject's row, or stretched by its left or right edge. While it moves, the bar shows the
dates and the duration it would land on, the target row is outlined and the days it would
cover are lit. On drop it keeps a dashed draft outline, gains a red edge if it now overlaps
another booking or an unavailability block, and the change count in the heading goes up.
Resizing works in whole days. The grid has one column per day, seven for the week, and the
bar reports "Thu 5 – Fri 6 · 2 days" as it moves. Half days were taken out of the
prototype on 2026-11-10; the specification still keeps them, so this is a simplification of the
prototype and not a change to the specification.

A drag on the ordinary schedule starts the draft by itself and lands in edit mode, which is
the answer the review asked for. A plain click still opens the booking card, so the two
gestures do not collide.

An unplaced job can be dragged out of the Unplaced list onto a row in the draft. It becomes
a draft bar the length of its duration, leaves the list, and the list's count goes down.

Keyboard remains the equal route: focus a bar, press Enter, and Move or resize adds to the
same draft.

### What the engine understands


Beyond `data-goto` and `data-goto-state`, a screen can use:

| Attribute | What it does |
|---|---|
| `data-pick` | The control takes the selection inside its group, and its siblings lose it. |
| `data-filter` + `data-tags` | Hides the rows that do not carry the tag. Several groups combine. |
| `data-filter-clear` | Puts every filter group back to its "all" option. |
| `data-filter-none` | A row shown only while nothing matches. |
| `data-remove` | Removes the closest matching ancestor, then recalculates line totals. |
| `data-add` + `data-add-into` | Appends a `<template>` row to a table body. |
| `data-toast` | Reports what happened, for an action that stays on the screen. |
| `data-toggle` | Flips a switch or a tick box. |
| `data-chip-toggle` | Flips one chip, for choices where several can be on. |
| `data-slot` + `data-slot-target` | Writes the picked slot into a summary line. |
| `data-lines`, `data-mins`, `data-price`, `data-range` | Recalculates duration, price and end time. |
| `data-search-in` + `data-search` | Typing in the box filters the list under it; `data-search-none` shows when nothing matches. |
| `data-filter-rows` + `data-tags` | A category dropdown that really hides the schedule rows and group headings that do not match. |
| `data-hide-unavailable`, `data-only-conflicts` | Chips that hide unavailability blocks, or rows with no conflict. |
| `data-count-changes` | The heading that counts the changes held in the draft. |
| `data-unplaced`, `data-unplaced-count`, `data-days` | The unplaced list a job can be dragged out of. |

## Changes after the PR review (2026-12-10)

- Hourly booking (21) lets a Phase 2 reviewer pick named subjects, a start and a duration. Phase 3 adds service pricing and the pool pickers.
- The public request (24) keeps its sample ID, BK-2231, and its chosen day and time through the bell (14), staff review (25) and the day board (18). Confirmation keeps the slot occupied. Decline frees it.
- The bell shows three occupancy notifications in phases 1–3. Phase 4 adds the public request and its review note, bringing the badge count to four.
