---
spec: .ai/specs/2026-11-10-planner-availability-window-validation.md
---

## Planner schedule size and date validation

Planner rejects weekly replacements exceeding 168 windows and rules exceeding 512 recurrence characters, 366 days of duration or 1,000 exclusions. Impossible calendar dates and invalid UUID filters return HTTP 400. A deleted rule set cannot receive new replacements. Weekly edits preserve unavailable hours, and a one-off block removes only the covered interval.

Each expansion examines at most 5,000 candidate starts per recurring rule, including excluded starts. A long availability query may omit later occurrences once it reaches that limit.

**Clients** should combine adjacent windows before sending each complete weekly schedule. Sending separate weekly batches overwrites earlier batches. Use bounded date-specific exceptions for exceptional days and query at most 100 UUIDs at once. Split long availability reads into shorter date ranges. After a successful rule-set edit, reload its version before sending another write.

**Operators** should review each organization's rules before upgrading. Page through `GET /api/planner/availability?page=1&pageSize=100` with a user who has `planner.view`. Check the recurrence text, duration and exclusion count against the limits above. Compare a sample of working hours and blocked periods before and after replacing oversized rules. Skipping an oversized unavailability rule during expansion can make a blocked period appear bookable. Oversized writes and redos are rejected. Monitor new 400 and 409 responses after deployment. No schema migration is required.
