# Bookings MVP interactive backend prototype

A static, pre-implementation prototype of the first release of the bookings module, derived from `.ai/specs/2026-12-18-bookings-mvp.md`: phase 1 (planning people, rooms and equipment by the day) plus booking by the hour (visits in minutes, the outside-working-hours warning, the day board and the week view).

It is a copy of `.ai/prototypes/bookings-module/`, which stays as it was and still draws the later phases. This copy keeps that prototype's screens, numbers and engine, makes the changes the MVP specification lists, and leaves out everything that belongs to later phases.

## Review

Open `index.html` directly, or serve this directory on localhost when browser automation requires HTTP:

```bash
python3 -m http.server 8899 --bind 127.0.0.1
```

Comments work as in the full prototype: they stay in this browser until a reviewer chooses **Export for repository** and replaces `comments.js`. This copy has its own prototype id, `bookings-mvp`, so its comments never mix with the full prototype's.

## Sample data

One fictional business, Willow Lane Vets, chosen because it uses every feature: people, rooms and equipment, bookings by the day and visits in minutes. The module is not built for one industry. The explanations on every screen are written for any business; only the sample names are the clinic's.

Today in the sample is Fri 6 Nov 2026. The timeline opens on Wed 4 to Tue 10 Nov. Every screen reads one set of sample data in `bookings.js`, so a change made on one screen shows on all the others. Changes last until the page is reloaded.

## Screens

| # | Screen | Part of the MVP |
|---|---|---|
| 1 | Bookings settings | Phase 1 |
| 2 | Timeline | Phase 1 and booking by the hour |
| 3 | Timeline — edit mode | Phase 1 and booking by the hour |
| 4 | Booking form | Phase 1 and booking by the hour |
| 5 | Booking card | Phase 1 |
| 6 | Place an unplaced booking | Phase 1 and booking by the hour |
| 7 | Unavailability | Phase 1 |
| 8 | All bookings | Phase 1 |
| 9 | Subjects | Phase 1 |
| 11 | Add subjects | Phase 1 |
| 12 | Categories | Phase 1 |
| 13 | Targets | Phase 1 |
| 14 | Notifications | Phase 1 |
| 15 | Timeline — viewer | Phase 1 and booking by the hour |
| 18 | Day board and week view | Booking by the hour |

Numbers are those of the full prototype, so earlier review comments still point at the right screens. Screens 10 (add a new subject), 16, 17 and 19–25 belong to later phases and are left out.

## What changed from the full prototype

- Left out: Confirm warnings (17), the catalog product (20), hourly booking with services (21), first free dates (22), booking pages (23), the public page (24) and request review (25), with every way into them; the phase filter and phase badges; teams; Month and Agenda.
- Settings (1): a Sources section with In use switches for Resources and Staff members. Leave, cleaning and breaks are always checked. Deleting a holiday or a category exception asks first.
- Timeline (2, 3, 15): a Timeline | Day | Week switch that keeps the category filter; unavailability reads "Unavailable", dates only, and is hidden from people without access to the availability schedules; a save with an unavailability warning goes through.
- Booking form (4): Duration in working days or minutes. In minutes: start date, start time, the free periods of the whole day as plain text (two lines at most, then a button for the rest), free subjects first, and warnings for a clash, outside working hours and unavailability before Save. Only a clash under Block stops the save. In the sample settings Vets are on Warn and Nurses on Block, so a busy vet opens the warning and a busy nurse the blocked state.
- Card (5), All bookings (8), Targets (13): a visit in minutes, and a target shown as "Removed person" after a personal-data erasure.
- Subjects (9, 11): subjects are only picked from Employees and Resources, with a link to them for anyone missing; the name and working hours are shown and changed there. A day can have several slots, weekdays can differ, and a day can be off. With no hours set, free periods are counted from 09:00 to 17:00 and nothing warns about hours.
- Subjects (9), Categories (12), Targets (13): the row menus and buttons work: edit, take out of use, link a customer, delete with a confirmation or a refusal; target forms open in a modal; 26 category icons and 10 colours.
- Day board and week view (18): the Unplaced column and the Unavailability and New booking buttons of the timeline; category filter, day stepping, a column count, an empty category, a failed read; dragging at any time, without an edit mode, in 15 minute steps within one category, a refused drop under Block springing back, Undo after every drop, and Enter on a focused visit opening Move.

- Sample data: Michał Sowa has eight short visits on Wed 11 Nov, so that a busy day can be seen: nine free periods, which take more than two lines on a phone. Dr Hanna Mazur has Wednesdays off and a gap on Thursdays; Tomasz Wilk, in Employees and not yet a subject, has a gap on Mondays and Wednesdays off; Dr Ewa Sikora has no hours set.

## Tests

`prototype.test.mjs` holds browser checks for the MVP journeys, walked through the app's own menu and buttons. Run them from the repository root after `yarn install` and `yarn playwright install chromium` (the second downloads the test browser):

```bash
node --test .ai/prototypes/bookings-mvp/prototype.test.mjs
```

`journeys.json` lists the tasks a person does here from start to finish, each beginning at the menu on the left. The `prototype-iteration` skill reads it to decide whether the prototype is ready for review.

## Limitations

- The HTML illustrates flow and layout; it is not production implementation.
- Icons use an embedded SVG sprite instead of `lucide-react`.
- Nothing is stored: a reload brings the sample data back.
- The pages in Employees and Resources are not drawn; a link to one says which page it would open.
- Text is hardcoded instead of translated through `useT()`.
- `tokens.css` is generated; `prototype.js`, `components.css` and `screens.css` are the engine copied from the full prototype and are not edited here. `bookings.js` holds the sample data and draws the screens of this copy.

On screens narrower than 48rem the in-frame side menu is hidden; below 64rem tables and the day board scroll sideways. Checked at 375 px, 768 px and in dark mode.
