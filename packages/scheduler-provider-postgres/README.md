# `@open-mercato/scheduler-provider-postgres`

PostgreSQL active-clock scheduler trigger provider (`open-mercato/postgres`) for Open Mercato.

Select explicitly with:

```bash
OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/postgres
QUEUE_STRATEGY=async
```

The provider drives host-owned reservation, outbox publication, stale-claim reconciliation, deployment heartbeat reporting, and batched retention pruning without ever holding direct tenant database handles or queue target payloads.
