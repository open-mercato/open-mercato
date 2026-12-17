---
title: "Load locale JSON compatibly with native ESM integration tests"
modules: ["webhooks"]
areas: ["testing", "integration"]
topics: ["i18n", "node-runtime", "testing"]
---

# Load locale JSON compatibly with native ESM integration tests

**Evidence:** While adding #11917 coverage, a plain locale JSON import passed the Webhooks TypeScript check but stopped native Playwright collection with `needs an import attribute of "type: json"`.

**Rule:** When integration tests read locale dictionaries, use a runtime-compatible JSON import or `readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')` followed by JSON parsing. Run native test collection as well as typechecking; compilation alone does not establish that Node can load the test.
