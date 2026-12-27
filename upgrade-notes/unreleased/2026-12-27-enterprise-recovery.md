## Preserve queued work and recover failed Enterprise operations (#14515)

No database migration is required. Deploy the application and workers together.

- Process executions use the workflow recorded at submission. New schedule registrations include a timing revision. Older jobs retain their slot IDs and cannot identify a previous cron expression for a reused slot. Re-save existing process schedules to refresh their registrations before changing timing.
- Review overlapping erasures created before this update and reconcile completed work before retrying. The new admission check prevents additional overlap. It leaves existing jobs and expired certificates unchanged.
- Verify stored backup cron expressions and record-lock settings against the intended policy. This update prevents further unintended changes and preserves the values already saved.
- Run checkpoint discard as a separate command. Combining it with a preview or resume now fails before opening the store.
- Treat a failed maintenance hold release as an unfinished operation. Retry release on the same handle after restoring storage, then check maintenance status before reopening.
