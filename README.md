# QA Evidence — PR #13372 (Issue #8092)

- `ci-40589828259-attempt0-failed.png`: Original CI failure screenshot from run `40589828259` / job `122498719253` / artifact `12778120115` (`TC-PROM-083-codes-backend-ui.spec.ts` attempt 0 at head `89eb0b7953fe544a3cce2852c39e3df5e1d81fd5`). Shows `/backend/codes/create` with `Code type` still showing `Static — one shared code` and the listbox closed after the pre-hydration click focused the trigger without opening it.
- PR #13372 itself is test-only (`skip-qa` automated-verification exemption; no UI-rendering files changed).
