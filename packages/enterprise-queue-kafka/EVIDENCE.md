# Kafka provider qualification

SDK capability spike verified on December 11, 2026 with Apache Kafka KRaft `apache/kafka:3.9.1` under Testcontainers and `@platformatic/kafka 2.20.0`.

## Step 2 SDK Capability Spike (`@platformatic/kafka 2.20.0`)

| Capability | Result | Details |
| --- | --- | --- |
| Metadata `cluster_id` & bootstrap alias parity | Passed | `admin.metadata({ topics: [], forceUpdate: true }).id` returned identical broker `cluster_id` across `127.0.0.1` and `localhost` bootstrap aliases |
| Idempotent `acks: -1` + pure-JS `gzip` produce | Passed | `Producer({ idempotent: true, acks: ProduceAcks.ALL, compression: CompressionAlgorithms.GZIP })` confirmed offsets with `producerId: 0n` |
| Pause/resume heartbeat liveness | Passed | Heartbeats continued firing (`consumer:heartbeat:end`: `0 -> 2`) while `MessagesStream` was paused |
| Rebalance & generation fencing | Passed | Second consumer join triggered `consumer:group:rebalance`, incremented `generationId` (`1 -> 2`), and transferred partition ownership cleanly |
| Custom `OAUTHBEARER` token callback | Passed | `protocol/sasl/oauth-bearer.js` supports async `token: () => Promise<string>`, `oauthBearerExtensions`, and re-authentication timers |
| Admin lag & config inspection APIs | Passed | `listOffsets` (earliest/latest), `listConsumerGroupOffsets`, `describeGroups`, and `describeConfigs` (`retention.ms`) all succeeded |
| Broker-coordinated DLT redrive within 10 s deadline | Passed | Completed group join, consume, `acks: -1` republish, commit, and close in `24 ms` (well below `10_000 ms` host deadline) |
| Group-less manual partition fetch (Phase 4 check) | Passed | Direct `metadata()` + `listOffsets(LATEST)` + `fetch()` delivered records with zero consumer groups created |
