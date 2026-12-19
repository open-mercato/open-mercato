---
spec: .ai/specs/2026-12-18-command-recovery-v1.md
---

## Command recovery v1 readiness and migration

The bounded implementation adds safe bus issuance/execution/inspection/reconciliation/proven-retry APIs and an audit_logs-owned durable ledger. The default contract registry is empty and no realm is activated. Do not enable a production realm until schema, managed purpose keys, encryption, each caller contract and deployed writer readiness are validated.

Legacy operation IDs remain freeform, including r1-like strings. Legacy recovery remains unprotected until an explicitly migrated realm uses trusted structured issuance and durable execution authority. Historical ambiguous or unrecorded retries cannot be treated as unused operations or automatically issued new tickets.

Migrated callers must preserve the same issued identity and complete intent across retries, handle unknown commit/delivery without blind retry, and use explicit proof/revision for a proven-rollback new attempt. Safe ambient execution is unsupported; existing ambient APIs retain their behavior. A protected realm must refuse legacy/generated-ID fallback even after feature disable.

Operators must deploy the reviewed additive schema explicitly, retain historical purpose keys and refusal metadata, configure approved payload retention/admission limits, and prove old writer/publisher quiescence before cutover or destructive retirement. No numeric production policy is supplied. Optional/custom hosts without required capabilities must refuse safe recovery rather than fall back to memory/cache.

No existing developer database migration, production admission, general event-provider redesign, release merge or QA waiver is authorized by this fragment.

Deploy the additive audit_logs migration and matching encryption map before registering any safe contract. Public CRUD and audit undo/redo routes keep their existing request shapes; no ticket endpoint is added. In a protected realm those legacy bus paths refuse before handler execution, so review each caller's transport and availability change before cutover. Section graphs, ambient execution, unrepresented hooks/interceptors and custom hosts are excluded from safe admission.

Retain recorded contract/normalizer/intent/result codec versions and purpose-key references for authorized historical lookup. New execution/retry requires the issued execution version tuple; restoring an archived result codec supports reads, not silently running a different handler. A never-attempted issuance has no execution outcome and safe inspection currently refuses it with `unsupported_contract`; do not infer that it is completed or automatically mint another ticket. Logical result expiry does not remove its execution fence.

Retirement is two phase: R1 fences all new authority; R2 requires actual quiescence. Unresolved publishers may block R2 indefinitely. A local void return is not external acceptance or retirement proof. Privacy erasure reports unresolved evidence as blocked and does not erase it or retire a whole realm automatically. Removing the mandatory ledger admission component or rolling back to a binary without it is unsafe after cutover and is prohibited by the deployment contract.

Review corrections preserve authorized, intent-bound inspection during retirement while acquisition/dispatch remain fenced. An active transaction on the actual registered EntityManager is unsupported ambient execution even when context markers are absent. A late strong receipt belongs only to its own stage and cannot certify earlier local-return work; unresolved earlier transports can keep R2 blocked indefinitely. The new proof column stores the actual opaque receipt encrypted as text, not an unrelated UUID, and is erased only after all invoked stages have quiescence proof. Missing trusted tenant context does not bypass mandatory legacy admission; the sole host metadata predicate below preserves only genuine unprotected legacy behavior without domain authorization.

The stop/drain cutover must include already-admitted tenantless legacy callers and all affected direct/CLI/worker/retry ingress, their actual transactions and publisher work. Do not register protection or reopen traffic while any of that work is active or unknown. A short registry read is not an online activation fence. Known-scope visibility must be complete within one independent transaction while retaining exact tenant and organization predicates; no role or policy elevation is implied. The sole host-wide exception is the metadata predicate below; no other unscoped read or domain authorization is granted.

Admission also verifies an actual active transaction inside the independent callback before SET LOCAL or any namespace read. Hosts configured to disable transactions must refuse as ledger_unavailable; invoking a transactional callback is not itself proof that the ORM opened a transaction. This is a fail-closed completeness precondition, not permission to override host transaction settings.

### Narrow legacy-admission metadata exception

For legacy command admission only, the trusted host ledger may evaluate whether a supplied command ID and mode are protected anywhere in its authoritative host namespace registry when trusted tenant scope is unresolved. This sole host-control metadata read may omit tenant/organization predicates and return only an existence boolean to admission. It must not select or disclose tenant/organization identifiers, realm names, principals, operation rows, fingerprints, keys, payloads, counts or receipts. A positive result refuses the missing-scope invocation with unsupported_scope. A negative result permits only the pre-existing legacy path; it grants no tenant/domain authorization. Unknown, incomplete or failed visibility refuses with the existing sanitized unavailable contract and must never be treated as absence. Known-scope admission retains exact tenant and exact organization predicates, including null organization, and likewise requires complete visibility of that applicable registry slice. No role elevation, RLS policy alteration, privilege grant, new endpoint, body-derived scope or optional default-empty catalogue is authorized. Protection persists through every namespace lifecycle state and after contract/feature disable and retirement. Registering protection requires the existing host-wide stop/drain/cutover procedure, including unresolved-scope legacy callers.

### Recorded approval for bounded host metadata admission

On 2026-12-19 the owner approved the exact bounded F3 amendment and narrow implementation scope: “Approve bounded amendment (recommended)” and “Approve narrow amendment (recommended)”. The host-control metadata paragraph above is operative within that source scope. Implementation validation and independent code approval remain required; this approval does not grant production admission, runtime/QA waivers, publication or any broader tenant-data access.
