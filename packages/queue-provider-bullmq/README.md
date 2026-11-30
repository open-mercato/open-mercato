# Open Mercato BullMQ queue provider

Configure `QUEUE_STRATEGY=async` and set `QUEUE_REDIS_URL` or `REDIS_URL` to use Redis-backed jobs and retries. `@open-mercato/queue` installs the stock provider for both existing consumers and the default app configuration. The application supplies a supported BullMQ version and can install BullMQ OpenTelemetry support.

Existing Redis jobs and the default BullMQ key prefix carry forward without conversion. Explicit connection options override app provider settings. Routing fingerprints include the resolved Redis host, port, database, queue name, and key prefix. Credential rotation does not change the fingerprint.

For direct Node.js consumers, the package root exports `createAsyncQueue` and the stock `queueDriver` descriptor. Application modules should use the queue host.
