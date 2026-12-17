---
pr: 11159
---

## Standalone app ESLint config ignores the Playwright report (#11159)

New apps scaffolded with `create-mercato-app` get an `eslint.config.mjs` that ignores `.ai/qa/test-results/**`. The template Playwright config writes its HTML report and trace viewer bundles there, and flat-config ESLint does not read `.gitignore`, so `yarn lint` linted those generated files after any integration test run.

Existing apps own their copy of `eslint.config.mjs`. To pick up the fix, add `'.ai/qa/test-results/**'` to its `ignores` list. No runtime change is involved.
