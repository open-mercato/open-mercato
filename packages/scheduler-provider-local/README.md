# `@open-mercato/scheduler-provider-local`

Default single-process local polling scheduler trigger provider (`open-mercato/local`) for Open Mercato development and local-queue setups.

Selected automatically when `OM_SCHEDULER_TRIGGER_PROVIDER` is unset and `QUEUE_STRATEGY` resolves to `local`, or explicitly via:

```bash
OM_SCHEDULER_TRIGGER_PROVIDER=open-mercato/local
QUEUE_STRATEGY=local
```
