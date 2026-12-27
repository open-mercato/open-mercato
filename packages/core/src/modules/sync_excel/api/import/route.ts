import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { translateMappingConflicts } from '../../lib/mapping-errors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { z } from 'zod'
import type { ProgressService } from '@open-mercato/core/modules/progress/lib/progressService'
import { isSyncRunOverlapError, type SyncRunService } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'
import { startDataSyncRun } from '@open-mercato/core/modules/data_sync/lib/start-run'
import { withRunInput } from '@open-mercato/core/modules/data_sync/lib/run-input'
import { SyncMapping } from '@open-mercato/core/modules/data_sync/data/entities'
import type { CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { SyncExcelUpload } from '../../data/entities'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { scopedSyncExcelUpload } from '../../lib/upload-storage'
import { createCursor } from '../../lib/adapters/customers'
import { resolveSyncExcelMapping } from '../../lib/source-mapping'
import {
  syncExcelImportRequestSchema,
  syncExcelImportResponseSchema,
} from '../../data/validators'
import { resolveSyncExcelConcreteScope } from '../../lib/scope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'

const logger = createLogger('sync_excel').child({ component: 'import' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['sync_excel.run'] },
}

const errorSchema = z.object({
  error: z.string(),
  conflicts: z.array(z.object({
    externalField: z.string(),
    localField: z.string(),
    columnIndices: z.array(z.number().int()),
    positions: z.array(z.number().int()),
    reason: z.enum(['ambiguous_header', 'duplicate_column_index', 'invalid_column_index', 'header_mismatch', 'duplicate_target_field']),
  })).optional(),
})

export const openApi = {
  tags: ['SyncExcel'],
  summary: 'Start a CSV import run for a stored sync_excel upload',
  methods: {
    POST: {
      summary: 'Start CSV import',
      responses: [
        { status: 201, description: 'Import run started', schema: syncExcelImportResponseSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 404, description: 'Upload not found', schema: errorSchema },
        { status: 409, description: 'Import overlap detected', schema: errorSchema },
        { status: 422, description: 'Invalid import payload or import blocked by a mutation guard', schema: errorSchema },
      ],
    },
  },
}

export async function POST(request: Request) {
  try {
    const auth = await getAuthFromRequest(request)
    if (!auth?.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const payload = await readJsonSafe(request)
    const parsedPayload = syncExcelImportRequestSchema.safeParse(payload)
    if (!parsedPayload.success) {
      return NextResponse.json({ error: 'Invalid import payload.' }, { status: 422 })
    }

    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const syncRunService = container.resolve('dataSyncRunService') as SyncRunService
    const progressService = container.resolve('progressService') as ProgressService
    const credentialsService = container.resolve('integrationCredentialsService') as CredentialsService
    const integrationStateService = container.resolve('integrationStateService') as IntegrationStateService
    const scopeResult = await resolveSyncExcelConcreteScope({ auth, container, request })
    if (!scopeResult.ok) {
      return NextResponse.json({ error: scopeResult.error }, { status: scopeResult.status })
    }
    const { scope } = scopeResult

    const upload = await findOneWithDecryption(
      em,
      SyncExcelUpload,
      {
        id: parsedPayload.data.uploadId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
      },
      undefined,
      scope,
    )

    if (!upload) {
      return NextResponse.json({ error: 'Upload preview not found.' }, { status: 404 })
    }

    const attachmentService = container.resolve<AttachmentService>('attachmentService')
    const attachmentInput = scopedSyncExcelUpload(upload, {
      ...auth,
      tenantId: scope.tenantId,
      orgId: scope.organizationId,
    })
    if (attachmentService.describeScoped) await attachmentService.describeScoped(attachmentInput)
    else await attachmentService.readScoped(attachmentInput)

    const guarded = await runRouteMutationGuards({
      container,
      req: request,
      auth: { userId: auth.sub, tenantId: scope.tenantId, organizationId: scope.organizationId },
      input: {
        resourceKind: 'sync_excel.upload',
        resourceId: upload.id,
        operation: 'update',
        mutationPayload: { ...parsedPayload.data },
      },
    })
    if (!guarded.ok) return guarded.response

    const guardedPayload = guarded.modifiedPayload
      ? syncExcelImportRequestSchema.safeParse({ ...parsedPayload.data, ...guarded.modifiedPayload })
      : parsedPayload
    if (!guardedPayload.success) {
      return NextResponse.json({ error: 'Invalid import payload.' }, { status: 422 })
    }
    const input = guardedPayload.data

    if (upload.entityType !== input.entityType) {
      return NextResponse.json({ error: 'Upload entity type does not match requested import target.' }, { status: 422 })
    }

    if (input.mapping.entityType !== input.entityType) {
      return NextResponse.json({ error: 'Mapping entity type does not match requested import target.' }, { status: 422 })
    }

    const resolvedMapping = resolveSyncExcelMapping(upload.headers, input.mapping)
    if (!resolvedMapping.ok) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translateMappingConflicts(resolvedMapping.conflicts, translate), conflicts: resolvedMapping.conflicts },
        { status: 422 },
      )
    }

    const overlap = await syncRunService.findRunningOverlap('sync_excel', input.entityType, 'import', scope)
    if (overlap) {
      return NextResponse.json({ error: 'A sync_excel import is already in progress for this entity type.' }, { status: 409 })
    }

    // Persist mapping, credentials, and integration state ONLY after admission
    // acquires the scope lock and confirms no competing sync_excel import won
    // the race. Losing requests roll back / never mutate shared settings and
    // return 409.
    const initialCursor = createCursor(upload.id, 0)
    const { run, progressJob } = await startDataSyncRun({
      syncRunService,
      progressService,
      scope: {
        ...scope,
        userId: auth.sub,
      },
      onAdmitted: async (tx, deferAfterCommit) => {
        const writeEm = tx ?? em
        const existingMapping = await findOneWithDecryption(
          writeEm,
          SyncMapping,
          {
            integrationId: 'sync_excel',
            entityType: input.entityType,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
          },
          undefined,
          scope,
        )
        if (existingMapping) {
          existingMapping.mapping = input.mapping
        } else {
          writeEm.persist(writeEm.create(SyncMapping, {
            integrationId: 'sync_excel',
            entityType: input.entityType,
            mapping: input.mapping,
            organizationId: scope.organizationId,
            tenantId: scope.tenantId,
          }))
        }

        await credentialsService.save('sync_excel', {}, scope, {
          deferAfterCommit,
        })
        await integrationStateService.upsert('sync_excel', { isEnabled: true }, scope)
      },
      input: {
        integrationId: 'sync_excel',
        entityType: input.entityType,
        direction: 'import',
        cursor: initialCursor,
        parameters: withRunInput(null, { initialCursor, mapping: input.mapping }),
        triggeredBy: auth.sub,
        batchSize: input.batchSize,
        progressJob: {
          jobType: 'sync_excel:import',
          name: `CSV import — ${input.entityType}`,
          description: upload.filename,
          meta: {
            integrationId: 'sync_excel',
            uploadId: upload.id,
            hiddenFromTopBar: false,
          },
        },
      },
    })

    await guarded.runAfterSuccess()

    return NextResponse.json(syncExcelImportResponseSchema.parse({
      runId: run.id,
      progressJobId: progressJob?.id ?? null,
      status: run.status,
    }), { status: 201 })
  } catch (error) {
    if (isSyncRunOverlapError(error)) {
      return NextResponse.json({ error: 'A sync_excel import is already in progress for this entity type.' }, { status: 409 })
    }
    if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? error.stack : undefined
    logger.error('Unhandled error starting import', { message, stack })
    return NextResponse.json(
      { error: 'Failed to start sync_excel import.' },
      { status: 500 },
    )
  }
}
