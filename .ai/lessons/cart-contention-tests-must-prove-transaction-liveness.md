---
title: "Cart contention tests must prove transaction liveness"
modules: ["cart", "sales", "shared", "wms", "catalog"]
areas: ["module-data", "integration", "testing"]
topics: ["transactions", "concurrency", "pool-liveness", "database-pool", "workers", "testing"]
---

# Cart contention tests must prove transaction liveness

The TC-CART-CONC-05 repair carried in PR #5801 showed that blocking advisory waiters can retain every pooled connection while the holder needs another pricing-service query. A local mutex passed one-cart tests but failed a native two-process, two-cart counterexample.

Validate small and normal pool sizes with multiple processes and keys. Release unsuccessful transaction attempts before waiting, and never replay a mutation or uncertain commit. A contention deadline needs an explicit HTTP contract. Limit no-write claims to requested mutation phases because request preflight activity or context repricing may already have persisted. The generic flaky-test lesson retains the original evidence; this focused record keeps the transaction routing tags separate from its six-topic limit.

Contention fixtures must include tables read by command preflight guards, and release held transactions in `finally` even when the expected lock wait never appears. In #11332, warehouse create undo checked inventory balances before reaching the primary index; the fixture omitted that table, then leaked its competing transaction when the wait assertion failed. Adding the missing entity and unconditional release restored both PostgreSQL rollback/retry cases and clean teardown.

Catalog price batching (#8069) exposed the same connection dependency in command admission. Opening the row transaction before invoking a recovery ledger that uses an independent transaction needs two simultaneous connections and can exhaust the pool. Admit the write before acquiring its owned transaction, keep the write-key pin through commit callbacks, and reuse the ambient command lifecycle for audit and isolated effects. Exercise the stock ledger with a one-connection PostgreSQL pool. A minimal fixture without the ledger cannot detect this failure.
