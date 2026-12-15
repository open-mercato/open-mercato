import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

/**
 * Optional S3-compatible object storage provider adapter (`OM_ENABLE_STORAGE_S3=true`).
 *
 * Ownership and delegation boundary (source-backed):
 * - Database tables: none owned by `storage_s3` (no entities or migrations).
 * - Provider configuration & credentials: tenant/org S3 credentials (`integration_credentials`
 *   with `user_id IS NULL`) and operational logs (`integration_logs`) are owned and classified
 *   by `integrations`; partition-level S3 configs (`attachment_partitions`) are owned by `attachments`.
 * - Quota & recovery state: `attachment_quota_reservations` rows (`storage_s3_upload`,
 *   `storage_s3_signed`, `storage_service`) are owned and exempted by `attachments`; the
 *   `storage-s3-quota-recovery` worker job payload carries only `{ reservationId, tenantId,
 *   organizationId, absenceCheck? }` with no subject personal data or object keys.
 * - Cache & local temp files: `storage_s3` owns no persistent cache; `S3StorageDriver.toLocalPath`
 *   writes an ephemeral `os.tmpdir()/s3-tmp-*` file (`0o600`) removed by its cleanup callback.
 * - Stored S3 objects (delegated to domain owners; no raw bucket enumeration or erasure):
 *   - S3-backed attachments are owned and erased by `attachments` (`attachments.files` `post_erase`
 *     driver via `attachmentService.deleteByIds` -> `S3StorageDriver.deleteStrict`).
 *   - Agent Orchestrator S3 namespaces (`agent-run-artifacts`, `agent-trace-artifacts`,
 *     `agent-trace-content`) are owned and erased by `agent_orchestrator`
 *     (`agent_orchestrator.runs` via `deleteArtifactBytes` / `deleteArtifact` ->
 *     `storageService.delete`, plus `agent_orchestrator:trace-content-retention` for
 *     short-lived `agent-trace-content`). In `gdpr_return`, only owner-approved
 *     `agent-run-artifacts` bytes are streamed (`agent_orchestrator.run_artifacts`); opaque
 *     `agent-trace-artifacts` and `agent-trace-content` telemetry stores are excluded.
 *   - Direct standalone S3 route uploads (`/api/storage-providers/s3/{upload,signed-url}`) and
 *     custom `storageService` callers carry no subject index in `storage_s3`; each calling module
 *     owns its own metadata, `privacy.ts` declaration, and key deletion lifecycle.
 */
export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
}

export default privacy
