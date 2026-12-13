# Vault-backed People integration coverage

Source: https://github.com/open-mercato/open-mercato/pull/11514#issuecomment-7353133705

Exercise People creation and export with the explicit Vault driver using the managed ephemeral runner. Use a fresh database and a disposable Vault instance so availability checks cannot disrupt other suites.

## Progress

- [x] Compare the existing CRM browser, PostgreSQL recovery and readiness tests with the requested scenario.
- [x] Add the opt-in fixture and functional tests.
- [x] Run the dedicated entry point and record the result.

On December 3 the managed runner passed both cases in 18.1 seconds with Vault 1.17.6, PostgreSQL 16 and Chromium 155. The browser download host returned HTTP 403 in this environment, so the local browser preparation step verified the installed Chromium executable. The unchanged Playwright suite used that executable. All 25 health-route tests and 19 packaged Vault driver tests passed.
