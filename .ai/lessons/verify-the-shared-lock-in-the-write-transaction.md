---
title: "Verify the shared lock in the write transaction"
modules: ["customers","shared"]
areas: ["module-data","testing"]
topics: ["advisory-locks","transactions","command-pattern"]
---

# Verify the shared lock in the write transaction

The contact type dictionary test in [PR #13799](https://github.com/open-mercato/open-mercato/pull/13799#pullrequestreview-6476325690) originally checked the SQL text. A direct query passed that assertion while skipping the shared helper's key and transaction checks.

For a command that joins an existing transaction, verify that `acquireAdvisoryXactLock` receives the same entity manager as the write and a tenant-qualified key. Let the real helper run and check that concurrent writes serialize through commit or rollback. The shared helper's own tests cover how it executes the lock.
