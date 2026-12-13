# Privacy declarations (`privacy.ts`)

- Every app module that defines database tables MUST ship `src/modules/<id>/privacy.ts` claiming each table in `dataClasses` (with a scoped DI `PrivacyHandler` registered in `di.ts`) or exempting it in `exemptTables` with an explicit reason.
- `src/__tests__/privacy-coverage.test.ts` runs `checkPrivacyCoverage({ moduleRoots: [APP_MODULES_ROOT], maxBaseline: 0 })` and fails on any unclaimed snapshot table.
- Keep handlers tenant/organization-scoped (`findWithDecryption`), dry-run safe (`opts.dryRun`), and free of peer-module ORM imports. Handlers stay inert when Enterprise `data_exit` is absent or disabled. See `src/modules/example/privacy.ts` and `src/modules/example/lib/privacy.ts` for the worked example.
