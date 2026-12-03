# Vault-backed People integration coverage

Source: https://github.com/open-mercato/open-mercato/pull/11514#issuecomment-7353133705

Exercise People creation and export with the explicit Vault driver using the managed ephemeral runner. Use a fresh database and a disposable Vault instance so availability checks cannot disrupt other suites.

## Progress

- [x] Compare the existing CRM browser, PostgreSQL recovery and readiness tests with the requested scenario.
- [x] Add the opt-in fixture and functional tests.
- [ ] Run the dedicated entry point and record the result.
