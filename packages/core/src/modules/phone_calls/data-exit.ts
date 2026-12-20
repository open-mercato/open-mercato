import type {
  DataExitContext,
  DataExitGdprReturnExternalObjectRef,
  DataExitModuleDeclaration,
} from '@open-mercato/shared/modules/data-exit'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Surfaces unmirrored provider-hosted call recordings as unresolved rather than
 * pretending GDPR tenant return is complete. Locally mirrored recordings linked
 * via `recording_attachment_id` are returned by `attachments.files`; remote
 * `recording_url` values carry provider access tokens and are omitted from table
 * projection and never fetched or echoed here.
 */
async function enumerateUnmirroredProviderRecordings(
  ctx: DataExitContext,
): Promise<DataExitGdprReturnExternalObjectRef[]> {
  if (ctx.signal?.aborted) {
    throw new Error('[internal] phone_calls_provider_recordings_aborted')
  }
  const tenantId = typeof ctx.scope?.tenantId === 'string' ? ctx.scope.tenantId.trim() : ''
  const organizationId = typeof ctx.scope?.organizationId === 'string' ? ctx.scope.organizationId.trim() : null
  if (!UUID_PATTERN.test(tenantId) || (organizationId !== null && !UUID_PATTERN.test(organizationId))) {
    throw new Error('[internal] phone_calls_provider_recordings_invalid_scope')
  }
  const em = ctx.em
  if (!em || typeof em.getConnection !== 'function') {
    throw new Error('[internal] phone_calls_provider_recordings_em_unavailable')
  }
  const connection = em.getConnection()
  if (!connection || typeof connection.execute !== 'function') {
    throw new Error('[internal] phone_calls_provider_recordings_em_unavailable')
  }
  const params: unknown[] = [tenantId]
  let sql = 'select count(*)::bigint as "count" from "phone_calls" where "tenant_id" = ?'
  if (organizationId !== null) {
    sql += ' and "organization_id" = ?'
    params.push(organizationId)
  }
  sql += ' and "recording_url" is not null and btrim("recording_url") <> \'\' and "recording_attachment_id" is null'
  const rows = await connection.execute<Array<{ count?: string | number }>>(sql, params)
  const count = Number(rows?.[0]?.count ?? 0)
  if (!Number.isFinite(count) || count > 0) {
    throw new Error('[internal] phone_calls_provider_recordings_unresolved')
  }
  return []
}

export const dataExit: DataExitModuleDeclaration = {
  gdprReturn: {
    entities: {
      'phone_calls:phone_call': {
        allowFields: [
          'id',
          'organization_id',
          'provider_key',
          'integration_id',
          'external_call_id',
          'external_conversation_id',
          'direction',
          'status',
          'started_at',
          'answered_at',
          'ended_at',
          'duration_seconds',
          'recording_attachment_id',
          'active_transcript_version_id',
          'active_summary_version_id',
          'communication_projection_id',
          'ingest_status',
          'last_ingested_at',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
      'phone_calls:phone_call_participant': {
        allowFields: [
          'id',
          'organization_id',
          'phone_call_id',
          'provider_participant_id',
          'role',
          'phone_number',
          'display_name',
          'email',
          'created_at',
          'updated_at',
        ],
      },
      'phone_calls:phone_call_transcript_version': {
        allowFields: [
          'id',
          'organization_id',
          'phone_call_id',
          'version',
          'source',
          'provider_key',
          'language',
          'segment_count',
          'created_at',
          'updated_at',
          'deleted_at',
        ],
      },
    },
    externalObjects: [
      {
        id: 'phone_calls.provider_recordings',
        kind: 'provider_recording',
        enumerate: enumerateUnmirroredProviderRecordings,
      },
    ],
  },
}

export default dataExit
