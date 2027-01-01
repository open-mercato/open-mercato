---
---

## External email budget enforcement for form invitations and sales quotes (#14952)

No database migration.

- Form invitation creation (`POST /api/forms/distributions/[distributionId]/invitations`), invitation resends (`POST /api/forms/distributions/[distributionId]/invitations/[invitationId]/send`), the `forms.invitation.sent` subscriber, and sales quote sends (`POST /api/sales/quotes/send`) now reserve quota from the shared `externalEmailBudget` service before mutating send state or sending mail.
- Requests that exceed the per-user hourly limit (`RATE_LIMIT_MESSAGES_EXTERNAL_USER_*`), per-tenant hourly limit (`RATE_LIMIT_MESSAGES_EXTERNAL_TENANT_*`), or per-tenant daily unique recipient cap (`messages.externalEmailDailyRecipientLimit`) now return HTTP `429` with `Retry-After` headers without creating invitations, marking quotes sent, or invoking `sendEmail`. Multi-recipient batches and quote CC copies charge their full outbound email count atomically against hourly windows as well as each distinct recipient against the daily cap.
- If the `externalEmailBudget` service is unavailable (for example when the `messages` module is disabled or the caller subject is invalid), these endpoints fail closed with HTTP `503` (and the `forms.invitation.sent` subscriber records `lastError` without calling `sendEmail`).
- Form invitation emails now pass `tenantId` and `organizationId` to `sendEmail` so tenant-scoped email settings apply instead of falling back to operator mail defaults.
