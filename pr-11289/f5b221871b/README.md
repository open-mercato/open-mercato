# Queue provider browser QA

Local and BullMQ both passed on queue revision `f5b221871b` with a production app, disposable Postgres, and a separate CLI worker. The BullMQ profile also used disposable Redis. Both runs started with a clean checkout and disabled Playwright retries.

Before the worker started, the selected queue held one job and both todos were still open. After the worker ran, the queue held one completion with no waiting, active, or failed jobs. The durable operation and both todo updates were checked through the application. The completed screenshots show the progress notification. The table refreshes separately.

| Provider | Selection | Queued | Completed | Environment |
| --- | --- | --- | --- | --- |
| Local | [Selection](local/selected-todos.png) | [Queued](local/queued-operation.png) | [Completed](local/completed-operation.png) | [Environment](local/environment.json) |
| BullMQ | [Selection](bullmq/selected-todos.png) | [Queued](bullmq/queued-operation.png) | [Completed](bullmq/completed-operation.png) | [Environment](bullmq/environment.json) |

[Re-run the queue QA script](https://github.com/open-mercato/open-mercato/blob/f5b221871b/scripts/qa/queue-providers.md)
