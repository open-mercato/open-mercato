import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { backupPutSchedulesSchema } from '../../data/validators'
import { backupSchedulesResponseSchema, backupsErrorSchema } from '../../lib/apiSchemas'
import {
  authorizeBackupsRequest,
  BACKUPS_SCHEDULE_RESOURCE_KIND,
  backupsApiError,
  backupsJsonResponse,
  runBackupsMutationGuards,
} from '../../lib/authorization'
import { closeBackupConfigDrivers, resolveBackupConfig } from '../../lib/config'
import { listBackupSchedules, saveBackupSchedules } from '../../lib/scheduleService'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['backups.view'] },
  PUT: { requireAuth: true, requireFeatures: ['backups.schedule'] },
}

export async function GET(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.view'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    const result = await listBackupSchedules(ctx.container, config)
    return backupsJsonResponse(result)
  } finally {
    await closeBackupConfigDrivers(config)
  }
}

export async function PUT(req: Request) {
  const authorized = await authorizeBackupsRequest(req, ['backups.schedule'])
  if (!authorized.ok) return authorized.response
  const { ctx } = authorized

  const body = await readJsonSafe(req, {})
  const parsed = backupPutSchedulesSchema.safeParse(body)
  if (!parsed.success) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
  }

  const guarded = await runBackupsMutationGuards(ctx, req, {
    resourceKind: BACKUPS_SCHEDULE_RESOURCE_KIND,
    resourceId: parsed.data.schedules[0]?.id ?? 'default',
    operation: 'update',
    payload: { schedules: parsed.data.schedules },
  })
  if (!guarded.ok) return guarded.response

  const effective = backupPutSchedulesSchema.safeParse({
    schedules: guarded.payload.schedules,
    expectedVersions: parsed.data.expectedVersions,
  })
  if (!effective.success) {
    return backupsApiError('validation_failed', 400, {
      fieldErrors: effective.error.flatten().fieldErrors,
    })
  }

  const config = await resolveBackupConfig(process.env, { describeOnly: true })
  try {
    const saved = await saveBackupSchedules(
      ctx.container,
      effective.data.schedules,
      config,
      effective.data.expectedVersions,
    )
    if (!saved.ok) {
      if (saved.conflict) return backupsJsonResponse(saved.conflict, { status: 409 })
      return backupsApiError(saved.code, saved.status, {
        ...(saved.missing ? { missing: saved.missing } : {}),
      })
    }

    await guarded.afterSuccess()

    return backupsJsonResponse({
      schedulerAvailable: true,
      schedules: saved.schedules,
    })
  } finally {
    await closeBackupConfigDrivers(config)
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Backups',
  summary: 'Read and update scheduled backups via schedulerService',
  methods: {
    GET: {
      summary: 'List configured backup schedules',
      responses: [
        { status: 200, description: 'Backup schedules', schema: backupSchedulesResponseSchema },
        { status: 401, description: 'Unauthenticated', schema: backupsErrorSchema },
        { status: 403, description: 'Forbidden', schema: backupsErrorSchema },
      ],
    },
    PUT: {
      summary: 'Create or update scheduled backups',
      requestBody: { contentType: 'application/json', schema: backupPutSchedulesSchema },
      responses: [
        { status: 200, description: 'Updated backup schedules', schema: backupSchedulesResponseSchema },
        { status: 400, description: 'Invalid cron, unknown destination, or minimum interval violation', schema: backupsErrorSchema },
        { status: 409, description: 'The schedule set changed since it was loaded', schema: backupsErrorSchema },
        { status: 412, description: 'Cannot enable schedule when destination is unconfigured', schema: backupsErrorSchema },
        { status: 503, description: 'Scheduler module unavailable', schema: backupsErrorSchema },
      ],
    },
  },
}
