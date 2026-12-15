import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { BackupRun } from '../../../../data/entities'
import { backupRunIdParamSchema } from '../../../../data/validators'
import { backupsErrorSchema } from '../../../../lib/apiSchemas'
import {
  authorizeBackupsRequest,
  backupsApiError,
  backupsJsonResponse,
} from '../../../../lib/authorization'
import { closeBackupConfigDrivers, resolveBackupConfig } from '../../../../lib/config'
import { manifestSchema } from '../../../../lib/engine/schemas'
import { createBackupArtifactStorage } from '../../../../lib/storage'
import { getEffectiveDestinations, resolveRunDestination } from '../../../../lib/storageTarget'

const logger = createLogger('backups').child({ component: 'api.runs.manifest' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
}

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> | { id: string } },
) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const params = await context.params
  const parsedId = backupRunIdParamSchema.safeParse(params)
  if (!parsedId.success) {
    return backupsApiError('not_found', 404)
  }

  const fork = ctx.em.fork()
  const run = await fork.findOne(BackupRun, { id: parsedId.data.id })
  if (!run || run.status === 'deleted' || run.deletionClaim || !run.storagePrefix) {
    return backupsApiError('manifest_not_found', 404)
  }

  const config = await resolveBackupConfig()
  try {
    const hasAnyTarget = getEffectiveDestinations(config).some((d) => d.configured && d.target !== null)
    if (!hasAnyTarget) {
      return backupsApiError('backup_not_configured', 412, { missing: config.missing })
    }
    const matched = resolveRunDestination(config, run)
    if (!matched || !matched.target) {
      return backupsApiError('target_unavailable', 409)
    }

    const storage = createBackupArtifactStorage(matched.target)
    let manifest
    try {
      manifest = await storage.readManifest(run.storagePrefix)
    } catch (error) {
      logger.error('Failed to read backup manifest from storage', { runId: run.id, err: error })
      reportTelemetryError(error, {
        module: 'backups',
        code: 'backups.manifest_read_failed',
        attributes: { runId: run.id },
      })
      return backupsApiError('manifest_read_failed', 502)
    } finally {
      await storage.close?.().catch(() => undefined)
    }
    if (!manifest) {
      return backupsApiError('manifest_not_found', 404)
    }

    // Re-validate strictly through manifestSchema so no unexpected or secret fields can ever leak
    const sanitized = manifestSchema.parse(manifest)
    delete sanitized.kmsCustody
    const url = new URL(req.url)
    const download = url.searchParams.get('download') === '1'

    return backupsJsonResponse(sanitized, {
      headers: download
        ? { 'Content-Disposition': `attachment; filename="backup-${run.id}-manifest.json"` }
        : {},
    })
  } finally {
    await closeBackupConfigDrivers(config)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Read non-secret backup manifest.json',
  methods: {
    GET: {
      summary: 'Download or inspect the non-secret backup manifest.json',
      responses: [
        { status: 200, description: 'Backup manifest JSON', schema: manifestSchema },
        { status: 404, description: 'Manifest not found', schema: backupsErrorSchema },
        { status: 409, description: 'Backup target for this archive is not currently configured', schema: backupsErrorSchema },
        { status: 412, description: 'Backup target not configured', schema: backupsErrorSchema },
      ],
    },
  },
}
