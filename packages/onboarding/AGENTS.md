# Onboarding Package — Agent Guidelines

Use `@open-mercato/onboarding` for setup wizards and guided flows during new tenant provisioning.

## Always

1. **MUST keep wizard steps idempotent** — re-running a step MUST NOT create duplicate data
2. **MUST persist state per tenant/organization** — use the ORM entities in `data/`
3. **MUST use shared email utilities** from `@open-mercato/shared/lib/email` for welcome/invitation emails
4. Keep all wizard copy in `i18n/<locale>.json`.

## Ask First

- Ask before changing tenant-creation ordering, default seeded data, or welcome/invitation email semantics.
- Ask before adding a wizard step that depends on external credentials or paid services.

## Never

- Never hard-code user-facing wizard or email strings.
- Never make a step accessible before its predecessor is complete.
- Never create duplicate tenant data when a step is retried.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/onboarding build
```

## Rules for Wizard Steps

- Each step MUST have a GET endpoint (fetch current state) and POST endpoint (save & advance)
- Steps are ordered — a step MUST NOT be accessible until its predecessor is complete
- Step validation logic lives in `lib/` — keep API handlers thin
- Frontend components in `frontend/` render each step's UI
- Existing `api/get/**` and `api/post/**` files are legacy compatibility routes. Treat `api/<step>/get|post/route.ts` as legacy too; never copy either HTTP-method-directory layout into new work.

## Adding a New Onboarding Step

1. Create step logic in `lib/<step-name>.ts` with validation and save functions
2. Create `api/<step-name>/route.ts` and export sibling `GET` and `POST` handlers from that file
3. Declare per-method route metadata beside those handlers; use the exact public/authenticated access contract required by the step
4. Create the frontend page under `frontend/<step-name>/page.tsx`
5. Add translations to `i18n/<locale>.json`
6. Register the step in the wizard step ordering configuration
7. Run `yarn generate` and verify both methods resolve at the intended route

## Module Setup Integration

Onboarding invokes module `setup.ts` hooks during tenant creation. Follow these rules:

| Hook | When it runs | MUST rules |
|------|-------------|------------|
| `onTenantCreated` | After tenant/org is created | MUST be idempotent — settings rows, sequences |
| `seedDefaults` | During init/onboarding | MUST seed structural/reference data (dictionaries, statuses) |
| `seedExamples` | During init/onboarding | MUST skip when `--no-examples` is set |

See `packages/core/AGENTS.md` → Module Setup for the full `setup.ts` contract.

## Structure

```
packages/onboarding/src/modules/onboarding/
├── api/          # New work: <step>/route.ts with sibling GET/POST handlers
│   ├── get/      # Legacy compatibility routes; do not copy
│   └── post/     # Legacy compatibility routes; do not copy
├── data/         # ORM entities for onboarding state
├── emails/       # Email templates (welcome, invitations)
├── frontend/     # Wizard UI components
├── i18n/         # Locale files
├── lib/          # Step logic, validation
└── migrations/   # Database migrations
```

## When Modifying Email Templates

- Templates live in `emails/` — use the shared email utilities from `@open-mercato/shared/lib/email`
- Keep email content translatable — reference i18n keys, not hardcoded strings
- Test email rendering before committing

## Pre-Provisioning Jurisdiction Screening

- Configure operator-approved rules via the server-only environment variable `OM_ONBOARDING_JURISDICTION_RULES` (never exposed through tenant settings or APIs).
- Format: ordered JSON array of strict rule objects `{ "id": "<unique-id>", "kind": "domain" | "tld", "value": "<dns-domain-or-tld>", "message"?: "<optional-en-notice>" }`.
- Behavior:
  - Unset, empty, or `[]` preserves default signup and verification behavior.
  - Matching is case-insensitive on DNS-label boundaries (`domain` matches exact domain and subdomains; `tld` matches the last DNS label); the first matching rule wins.
  - Evaluated before account lookup / request writes in `POST /api/onboarding/onboarding` (`403` JSON `{ ok: false, error }`) and after token/state validation before taking a processing lease in `GET /api/onboarding/onboarding/verify` (`403` plain text).
  - Fail-closed: any malformed JSON, duplicate `id`, unsupported criterion/key, invalid DNS syntax, or evaluation error blocks signup/pending verification with `503` and an internal error code omitting raw configuration.
  - Compliance and unavailable notices are always served in English (`Content-Language: en`, `Cache-Control: no-store`) from the English onboarding locale unless a rule specifies its own English `message`.
  - Denied attempts emit a minimized structured audit log (`timestamp`, `phase`, `reason`, `ruleId`, `matchedDomain`) and the persistent internal event `onboarding.signup.blocked` (`timestamp`, `ruleId` when matched, `reason`, `phase`). Reporting errors never authorize provisioning.
