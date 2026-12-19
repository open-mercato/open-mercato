# QA risk checklist

Recurring risks from manual QA of Open Mercato, grouped by area. `om-auto-qa-pr` reads it before writing a scenario, and human testers can use it the same way. Add one line when a bug reaches a human that automated QA missed.

## Sales documents and money

- Recheck discounts after every cart or line change, also on shipping, with multi-currency and with tax rounding.
- A change of quantity alone must update both net and gross totals.
- Line discounts on quantities above 1 must not be applied twice.
- Header totals on a new document must not stay at 0.00.
- Returns, and undo or redo of a return, must keep paid and refunded totals.
- On invoiced recurring orders, check that the Returns tab explains the credit-memo refusal directly instead of showing an empty-lines return dialog, reopened accepted quote links show an unavailable state instead of a generic load error, and inline summary card editors (Status, Currency) stay inside their card at 1200 px.
- A failed email on send must not leave the page stale or the status changed without notice.
- Customer and contact changed in one save must not store unreadable values.

## Conflicts and record locks

- A refused save that keeps the window open needs a two-field test: user A edits one field, user B another, A saves twice.
- A stale second tab shows its conflict only after the tab regains focus.
- A form that saves other records must use each record's own version, or it raises a false conflict.
- A record changed by the app itself, such as adding lines, must not raise a conflict for the same user.
- On embedded `CrudForm` hosts (such as Staff team member Details), edit a field while a slow save is in flight: the form must stay on the same route with the newer edit retained and save cleanly on a second submit without losing the URL or raising a self-409.

## Permissions, tenants, sessions

- Every new route: from tenant B, request tenant A's ids and expect 404.
- Check "All organizations" on reads and on writes. The symptom can be an endless reload, not an error.
- Test organization scope as a non-superadmin admin with two organizations. A superadmin hides home-versus-selected bugs, because only its session follows the top-bar switcher.
- Switch organization in the top bar without reloading: lists, calendars and detail views must refetch. Then create a record with the non-home organization selected and check that it lands there.
- On a fresh login, start editing while the organization switcher is loading. An edit survives initialization of the same scope, and switching scopes rechecks the form policy.
- Seeded `employee` is not a no-permission role for sales. Build a narrow role.
- A role that cannot use an action must not see it, and direct URLs must be refused too.
- Run a negative control, so that "still visible" proves something.
- A new role feature reaches existing tenants only after sync.
- A security fix needs a test that failed before the fix, not a random token.
- Internal message attachments: a same-organization user who is neither sender nor recipient (even with `attachments.view` or `attachments.manage`) must not download (`/api/attachments/file/:id`), list (`/api/attachments/library`), or re-link the file.
- Compare organization list views with the switcher for a restricted role, and verify that partition codes can be reused by independent owners.
- For tenant RLS, follow the documented migration command in a database with no pending migrations. Confirm the canary policy is enabled and forced, then complete self-service company onboarding as a restricted runtime user.
- Unauthorized roles on `[id]` mutation routes must fail authorization (403) before record lookup so real and random UUIDs cannot diverge (403 vs 404); audience-scoped UI routes must match the API permission split (`requireAnyFeatures`) and reject unsupported `allowedMethods` for the target audience.

## Encryption

- Check detail, list and CSV export for raw ciphertext.
- Dedup on an encrypted column can create duplicates.
- Emails read from an encrypted column need decryption before sending.

## CRM

- Compare a late-night meeting in the deal activity and CRM calendar with the browser in a different time zone. Verify the day, displayed time, and drag-to-schedule result.
- Test person, company and deal pages. Old and new detail pages differ.
- Open the edit dialog of a completed activity and save a title change: dates must not move.
- A feature behind a toggle needs the toggle on. Records made in one mode may not appear in the other.

## Portal and email

- Invitations must create the user, not only answer 201.
- Check that the email really arrives and that its link opens the right organization.
- Portal MFA: test grace-period notice for customers enrolled in a disallowed method and for customers without `portal.security.mfa.manage` (CTA must not lead to Access Denied), verify admin Reset MFA clears verification lockouts and displays Pending vs Overdue by deadline, and verify recovery-code regeneration rejects zero-method users.

## Numbers and locale

- A number must redisplay with the locale comma after reload.
- A cleared number field must stay empty until typed, not snap back to a default.
- Invalid text must not turn into 0.
- Compare single date and date range pickers, because they resolve the locale differently.
- When testing custom date/time formatting locales, include a non-bundled locale (e.g. `fr-FR`, `ja-JP`, `zh-CN`, `ru-RU`) with weekday (`EEEE`), 12h period (`h:mm a`), ordinal (`do`), quarter (`QQQQ`), and era (`GGGG`) tokens, and test blur-revert after typing an invalid time zone in Profile > Time zone.
- Verify grouped dashboard totals against the ungrouped metric and include a daily series longer than 100 days.
- A select left empty must not show a raw enum code.

## Translations

- Check page title, breadcrumb and visual editors as well as the form body.
- Dictionary entries have two translation paths, and a screen may use only one.
- Check the translation input's accessible name and full width at mobile and desktop sizes. Saving a custom-field label must leave the indexer error log clear.
- The product default is English; saved preferences may choose another locale. Select Polish explicitly for decimal-comma checks and record the selected language.

## Data integrity

- Soft-delete uniqueness conflicts must answer 409 or 422, not 500.
- A secondary write path must apply the same validation as the main form.
- Migrations: test on a database with existing data, and check derived fields and existing tenants.
- Custom fields: test list and detail, and typed values after import.
- Submit a new record while custom-field definitions are loading. The first save should use the configured defaults for untouched fields.

## Lists and tables

- Test header stability after reload on lists beyond those the PR names.
- On URL-backed lists, change page-specific filters after typing a search and verify that both filters and the search survive reload.
- Check late injected columns, saved views and default-hidden columns.
- Check narrow widths: columns and row actions must stay reachable.
- On URL-backed lists, open an out-of-range `?page=999` URL and verify it clamps to the last valid page rather than rendering an empty table with an inverted counter; when testing boolean `No`/`false` filters (such as Currencies "Show base currency only"), confirm the list query actually narrows instead of only displaying an active chip.

## Background work

- Queue names must work in Redis mode, not only in local mode.
- Long operations need polling while active, plus a manual refresh.
- Persistent events run with a delay. Wait before reporting that a trigger did not fire.
- An async workflow step must resume in a separate worker process.
- With tenant RLS on, force a deterministic built-in schedule due and wait for both timestamps to advance. After order creation, verify the workflow, access log, and query-index coverage persist after the request ends.
- For external form delivery, test an organization that predates integration setup. Verify that a credential-free integration saves and syncs without stored credentials and provisions its recovery schedule.

## Optional modules

- With Attachments disabled, try sending, replying, forwarding and saving a draft through the message composer. The unavailable attachment control should stay hidden.
- With Configs disabled, saving custom-entity settings should explain why storage is unavailable. With Translations disabled, initializing the query index should leave the translation error log clear.
- With Customers disabled, open manual address editors in Sales quote/order forms: no `/api/customers/*` request should fire, Customers settings links stay hidden, and the address type selector exposes an accessible name.

## Undo and audit

- Undo and redo must restore linked balances, stock and child rows.
- Undo of a sales-order warehouse reassignment must restore the prior warehouse rather than leaving the new assignment unchanged.
- A refused undo must leave the data unchanged and say why.

## Keyboard and dialogs

- Verify password input autocomplete and the accessible description of password requirements.

- Escape in a nested layer closes only that layer.
- Cmd/Ctrl+Enter submits and Escape cancels in every dialog, also after an error.
- For staff portal sign-in email correction, verify Escape, Cancel after validation fails, and Close restore focus to the trigger. Follow the actual confirmation email link and verify the user can sign in with their existing password.
- For the create-app picker, exercise wrapped titles and warnings at 80×24 and 80×15. Check Ctrl+C in both the searchable and numbered prompts, and parity with and without a recipe on an older catalog line that has no legacy command.

## False alarms

- A slow first load on dev can look like a render loop. Retry on a warm page or a production build.
- A 500 on dev fails the step until the same step passes on a production build. Report both observations.
- Injected tabs can take 20 to 40 seconds on dev. Wait 60 seconds and check the role's permissions.
- A demo banner at the bottom of the page can intercept clicks.
- A dev runtime banner appears on 409 and 400 answers that the scenario expected before it ran. The banner is not a bug. A 4xx the scenario did not expect is.
- Seeded prices can have net equal to gross. Create a correct price before reporting a total.
- `ENABLE_CRUD_API_CACHE=true` keeps lists stale locally for up to 5 minutes.
