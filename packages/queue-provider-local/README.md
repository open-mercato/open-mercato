# Open Mercato Local queue provider

The default `QUEUE_STRATEGY=local` provider stores jobs in files shared by processes on the same filesystem. `@open-mercato/queue` installs and supports it by default, including for applications that upgrade without an app provider registry.

Set `QUEUE_BASE_DIR` to place the files on a durable volume. Explicit `createQueue` options override app provider settings. Existing queue files, locks, and processing behavior carry forward without conversion. When checking routing fingerprints, keep the generated `.queue-storage-id` on the same volume as the jobs. Separate storage volumes must initialize their own identity.

For direct Node.js consumers, the package root exports `createLocalQueue` and the stock `queueDriver` descriptor. Application modules should use the queue host.
