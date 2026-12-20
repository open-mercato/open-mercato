---
spec: .ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md
---

## GDPR all-module privacy coverage & standalone coverage gate

Every core, package, Enterprise, and reference template module now ships a
`privacy.ts` declaration covering all of its database tables (`dataClasses` or
reasoned `exemptTables`), reducing `privacy-coverage-baseline.json` to an empty
baseline (`0` tables).

- **Ordinary staff user deletion:** Deleting a staff user (`auth.user.deleted`)
  now cleans up notifications, push deliveries, registered devices, session API
  keys, personal perspectives, user dashboards, per-user integration
  credentials, onboarding requests, communication-channel disconnects, SSO
  identities/grants/SCIM logs, and security MFA/sudo rows via persistent
  subscribers using `readAuthUserDeletedPayload`.
- **Standalone apps (`create-mercato-app`):** Generated apps now ship
  `src/__tests__/privacy-coverage.test.ts` enforcing zero unclaimed snapshot
  tables (`maxBaseline: 0`), alongside a worked `privacy.ts` + DI handler in
  `src/modules/example/`.
- **Module facts (`module-facts.ts`):** Generated module fact sheets and JSON
  catalogs now include source-linked `privacy` metadata (`ownedContracts.privacy`
  and `privacy.{dataClasses,exemptTables}`) additively while preserving v1/v2
  consumer contracts.
