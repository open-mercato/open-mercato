---
kind: upgrade-note
---

## Deactivated staff accounts no longer receive notifications (#13980)

**Behavior** — users whose account is switched off (`isConfirmed = false`, the "Active"
switch on the user form) are now treated like deleted users by the notifications module:

- role and feature fan-out (`createForRole`, `createForFeature`) skip them;
- `createBatch` silently drops them and still notifies the active recipients;
- `create` for a single deactivated recipient returns the existing 404
  "Notification recipient not found", the same as for a deleted user;
- a notification queued before the account was deactivated is not delivered on any
  channel (in-app event, e-mail, push).

`getScopedNotificationRecipientUserIds` (`@open-mercato/core/modules/notifications/lib/notificationRecipients`)
keeps its signature but now returns only active recipients. Use the new
`resolveNotificationRecipientScope` when you need the in-scope set that still includes
deactivated users.

**Enterprise SSO / SCIM** — SCIM deactivation (`active: false` or `DELETE`) now also sets the
user's `isConfirmed` to `false`, and SCIM reactivation restores it once no other SCIM
deactivation for that user remains open. Users deactivated over SCIM before this release keep
`isConfirmed = true`; to apply the flag to them, run once:

```sql
update users set is_confirmed = false
where deleted_at is null
  and id in (select user_id from sso_user_deactivations where reactivated_at is null);
```

No database migration is required.
