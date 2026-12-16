# RabbitMQ provider qualification

Verified on November 30, 2026 with RabbitMQ `4.3.8-management` under Testcontainers on Linux arm64. Image digest `sha256:92c85942f6ed6e17a7da56cb4f7b721ee708c472217a9b506717ac11314622a6`. Client `amqplib 2.4.2`.

| Check | Result |
| --- | --- |
| Route and Enterprise activation tests | 9 passed |
| Real quorum broker tests | 8 passed |
| Type check and compiled package build | Passed |
| Packaged manifest and commercial boundaries | Verified |

The broker tests used distinct disposable queue names and tested TLS with a fixture CA and hostname verification, loopback AMQP, publish confirms and mandatory returns, cancelled-consumer redelivery, healthy work after poison, selected redrive, untrusted TLS refusal, unavailable dead-letter destination retention, broker restart, and input limits. Test teardown removed the container, anonymous volumes and temporary TLS files.

Re-run the [qualification commands](RUNBOOK.md#re-run-qualification). This evidence covers the adapter API against a single real RabbitMQ node. Production failover between quorum members and application-level qualification need separate evidence.
