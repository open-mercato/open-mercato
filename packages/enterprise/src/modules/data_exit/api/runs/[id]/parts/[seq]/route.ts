import { Readable } from 'node:stream'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { DataExitPart } from '../../../../../data/entities'
import { dataExitRunIdSchema } from '../../../../../data/validators'
import { apiError, hasScopeFeatures, loadAccessibleRun, resolveDataExitRequest } from '../../../../../lib/apiContext'
import { dataExitErrorSchema } from '../../../../../lib/apiSchemas'
import { recordPartDownload } from '../../../../../lib/downloadAudit'
import { runProfile } from '../../../../../lib/gdprReturn'
import { createContainerPartStorage } from '../../../../../lib/runService'
import { runScope } from '../../../../../lib/runWorker'

const logger = createLogger('data_exit').child({ component: 'api.download' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['data_exit.view', 'data_exit.download'] },
}

type RouteContext = { params: Promise<{ id: string; seq: string }> }

const seqSchema = z.coerce.number().int().min(1)

export async function GET(req: Request, route: RouteContext) {
  const params = await route.params
  const seq = seqSchema.safeParse(params.seq)
  if (!dataExitRunIdSchema.safeParse(params.id).success || !seq.success) return apiError('not_found', 404)
  const resolved = await resolveDataExitRequest(req)
  if (!resolved.ok) return resolved.response
  const { ctx } = resolved
  const run = await loadAccessibleRun(ctx, params.id)
  if (!run) return apiError('not_found', 404)
  const scope = runScope(run)
  if (!(await hasScopeFeatures(ctx, scope, ['data_exit.download']))) return apiError('forbidden', 403)
  const profile = runProfile(run)
  if (run.kind === 'subject') {
    if (!(await hasScopeFeatures(ctx, scope, ['data_exit.subject_export']))) {
      return apiError('subject_forbidden', 403)
    }
  } else if ((run.mode === 'plain' || profile === 'gdpr_return') && !(await hasScopeFeatures(ctx, scope, ['data_exit.export_plain']))) {
    return apiError('plain_forbidden', 403)
  }
  const part = await ctx.em.findOne(DataExitPart, { runId: run.id, seq: seq.data })
  if (!part) return apiError('not_found', 404)
  if (part.deletedAt || run.status === 'expired') return apiError('part_expired', 410)
  let stream: Readable
  try {
    stream = await createContainerPartStorage(ctx.container).open(scope, part.storageKey)
  } catch (error) {
    logger.error('Failed to open a data exit part', { err: error, runId: run.id, seq: part.seq })
    getTelemetryRuntime()?.reportError(error, { module: 'data_exit', code: 'data_exit.download_failed' })
    return apiError('storage_unavailable', 503)
  }
  await recordPartDownload(ctx.container, {
    runId: run.id,
    seq: part.seq,
    tenantId: run.tenantId,
    organizationId: run.organizationId ?? null,
    actorSubject: ctx.auth.sub,
    mode: run.mode,
    profile,
  })
  const fileName = `data-exit-${run.id}-part-${String(part.seq).padStart(4, '0')}.zip`
  return new Response(Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Length': String(part.sizeBytes),
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'Cache-Control': 'no-store, private',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Data Exit',
  summary: 'Download a data exit archive part',
  methods: {
    GET: {
      summary: 'Download an archive part',
      description:
        'Streams one ZIP part. Requires data_exit.download at download time and access to the run scope. Every download writes an action log entry and emits data_exit.part.downloaded (ids only).',
      responses: [{ status: 200, description: 'ZIP archive part (application/zip)' }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: dataExitErrorSchema },
        { status: 403, description: 'Missing data_exit.download', schema: dataExitErrorSchema },
        { status: 404, description: 'Run or part not found, or outside the caller access', schema: dataExitErrorSchema },
        { status: 410, description: 'part_expired: retention ended and the part is unavailable', schema: dataExitErrorSchema },
        { status: 503, description: 'storage_unavailable', schema: dataExitErrorSchema },
      ],
    },
  },
}
