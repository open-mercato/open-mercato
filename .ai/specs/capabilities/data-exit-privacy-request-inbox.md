# Capability: data-exit-privacy-request-inbox

Enterprise privacy request ledger, scoped staff review inbox, customer portal self-intake, operator CLI, and approval-gated MCP intake wired to Enterprise Data Exit over the `dataExitSubjectService` DI contract.

## Requirement: Record a request without running it

The system SHALL record scoped access/export and removal requests with an opaque receipt, server capture time, source, and available trusted origin metadata without starting a Data Exit run.

### Scenario: Portal or staff intake records a request without execution

- WHEN a customer submits **Request data removal** in their authenticated portal, or a scoped intake actor records an access/export or removal request
- THEN the service records one request with a receipt, server capture time, source, and available trusted origin metadata and starts no Data Exit run

### Scenario: Retried intake deduplicates replays and rejects payload drift

- WHEN the same intake actor retries the same idempotency key and payload
- THEN the service returns the existing receipt; a different payload under that key returns a `409` conflict; an open portal removal request for the same customer returns its existing receipt without revealing another customer's case

Source: .ai/specs/enterprise/GDPR/2026-12-09-data-exit-privacy-request-inbox.md

## Requirement: Require review and final confirmation

The system SHALL enforce two explicit server-bound confirmation steps before handing a verified privacy request action to Enterprise Data Exit.

### Scenario: Exiting final confirmation starts no Data Exit run

- WHEN an operator verifies a subject and confirms the action preview but exits the final confirmation
- THEN no Data Exit run exists for that action

### Scenario: Completing both confirmations admits one scoped run

- WHEN an operator with `privacy.requests.execute` and the relevant Data Exit mode feature completes both confirmations for the same in-scope subject, request version, and fresh plan
- THEN `dataExitSubjectService` accepts at most one linked run using the scoped idempotency key and applies Data Exit's approval policy

### Scenario: State, permission, scope, or plan drift invalidates confirmation

- WHEN the scope, verified identity, permission, action, or plan changes
- THEN confirmation expires or is rejected and the inbox requires fresh review before any enqueue

Source: .ai/specs/enterprise/GDPR/2026-12-09-data-exit-privacy-request-inbox.md

## Requirement: Reconcile processing and response separately

The system SHALL project linked Data Exit run outcomes independently of closing the case and recording response delivery.

### Scenario: Runner outcome projects without closing the request

- WHEN the linked Data Exit run completes, refuses, expires, or stops incomplete
- THEN the inbox reflects that outcome and preserves the runner's evidence and retry rules; a completed run becomes `ready_for_response`

### Scenario: Recording a delivered response or disposition closes the case

- WHEN staff record a delivered response (`response_sent`) or an approved non-run disposition
- THEN the case closes with actor and time and cannot enqueue a second run; active or incomplete destructive work cannot be closed

Source: .ai/specs/enterprise/GDPR/2026-12-09-data-exit-privacy-request-inbox.md
