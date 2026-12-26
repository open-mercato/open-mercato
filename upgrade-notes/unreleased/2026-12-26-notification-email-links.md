## Notification emails link to the notification's record and omit command actions (#12274)

No database migration, configuration change, or new environment variable.

- When a notification has a safe same-origin `linkHref`, its email now shows a primary "View details" button to that record (absolute on the panel origin). "Open notification center" becomes a secondary link. Emails for notifications without `linkHref` are unchanged.
- Email action buttons are rendered only for actions with a safe `href`. Command actions (`commandId` without `href`) and actions whose stored `href` is unsafe are omitted. Previously they rendered as buttons that opened the notification center.
- `NotificationDeliveryContext` gains an optional, email-specific `linkUrl` (additive). The deprecated `actionLinks` extra follows the rule above. Custom strategies that read `actionLinks` no longer receive panel-link entries for command actions.
