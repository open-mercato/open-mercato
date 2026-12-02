# Capability: npm-queue-drivers

Open Mercato deploys npm-packaged default queue providers and allows operators to route qualified workloads to explicitly installed drivers.

## Requirement: Package the default providers behind the provider bootstrap

The standard app and standalone template select the same Local and BullMQ npm providers as direct consumers of `@open-mercato/queue`. Existing factory signatures, strategy names, default options, storage formats and legacy import paths continue to work. App registrations can override default provider settings while explicit factory options retain precedence.

### Scenario: Existing app or standalone queue script upgrades

- WHEN a deployment retains its queue files or Redis resources during an upgrade or rollback
- THEN both versions can enqueue and consume jobs on the same transport

Source: [Queue provider design PR #10510](https://github.com/open-mercato/open-mercato/pull/10510)

## Requirement: Explicit queue routing

An explicit npm selection serves the named qualified queues and the configured baseline serves unlisted and reserved queues. Missing or incompatible registrations and routes fail closed. Compare redacted routing fingerprints and worker readiness before resuming producers at cutover.

### Scenario: External route in a mixed deployment

- WHEN the configured npm driver serves the example bulk-complete queue
- THEN its producer and worker use that driver, and the recovery dispatcher, scheduler and events keep using the declared baseline

Source: [Queue provider design PR #10510](https://github.com/open-mercato/open-mercato/pull/10510)

## Requirement: Installable queue driver packages

The public v1 contract lets operators register a driver by its installed name. The application compares the selected package's static metadata with its runtime export and checks Enterprise activation before loading commercial driver code.

### Scenario: Partner implementation with no platform source changes

- WHEN an operator registers an independently packed OSS provider
- THEN a producer and separate worker can publish and consume a qualified workload with Enterprise disabled or enabled

Source: [Queue provider design PR #10510](https://github.com/open-mercato/open-mercato/pull/10510)

## Requirement: Safe settlement and dead-letter recovery

Drivers acknowledge only completed work. They expose the limits of their redelivery and dead-letter guarantees. Route requirements for payload size, native delay, leasing, abandonment and dead-letter guarantees are checked before the broker is opened. Selective redrive confirms publication before acknowledging the recoverable DLQ copy.

### Scenario: Broker or worker interruption

- WHEN broker readiness fails or a worker stops before settling a job
- THEN explicit routes do not fall back to the baseline transport, and the job may redeliver within the provider's retention window

Source: [Queue provider design PR #10510](https://github.com/open-mercato/open-mercato/pull/10510)

## Requirement: Explicit limitations

The queue operator commands report the provider's available metrics and redrive capabilities. Destructive database reset is blocked while npm routes are active. Cloud provider Testcontainers and emulator results describe local behavior. Promoting a managed profile requires hosted sandbox evidence.

Source: [Queue provider design PR #10510](https://github.com/open-mercato/open-mercato/pull/10510)
