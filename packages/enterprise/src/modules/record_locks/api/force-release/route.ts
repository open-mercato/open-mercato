import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  recordLockErrorSchema,
  recordLockForceReleaseResponseSchema,
  recordLockForceReleaseSchema,
} from '../../data/validators'
import {
  recordLockNotFoundResponse,
  redactLockPersonalData,
  redactLockPersonalDataSync,
  resolveRecordLocksApiContext,
  type RedactableLockPayload,
} from '../utils'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['record_locks.force_release'] },
}

export async function POST(req: Request) {
  const ctxOrResponse = await resolveRecordLocksApiContext(req)
  if (ctxOrResponse instanceof Response) return ctxOrResponse

  const body = await req.json().catch(() => ({}))
  const parsed = recordLockForceReleaseSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid force-release payload', details: parsed.error.issues }, { status: 400 })
  }
  if (ctxOrResponse.hasReadScope === false) return recordLockNotFoundResponse()

  const result = await ctxOrResponse.recordLockService.forceRelease({
    resourceKind: parsed.data.resourceKind,
    resourceId: parsed.data.resourceId,
    reason: parsed.data.reason,
    tenantId: ctxOrResponse.auth.tenantId,
    organizationId: ctxOrResponse.organizationId,
    userId: ctxOrResponse.auth.sub,
  })

  if (!result.released) {
    if (result.code === 'record_not_found') return recordLockNotFoundResponse()
    return NextResponse.json(
      {
        error: 'Force release unavailable',
        code: 'record_force_release_unavailable',
      },
      { status: 409 },
    )
  }

  let lock: RedactableLockPayload | null = null
  if (result.lock) {
    try {
      // Isolate user lookup from any request-scoped EM state when redacting queue metadata.
      const em = ctxOrResponse.container.resolve<EntityManager>('em').fork()
      lock = await redactLockPersonalData(em, result.lock as RedactableLockPayload, {
        tenantId: ctxOrResponse.auth.tenantId,
        organizationId: ctxOrResponse.organizationId ?? null,
      })
    } catch (error) {
      reportTelemetryError(error, {
        module: 'record_locks',
        code: 'record_locks.force_release.redaction_lookup_failed',
        attributes: {
          resourceKind: parsed.data.resourceKind,
          resourceId: parsed.data.resourceId,
        },
      })
      lock = redactLockPersonalDataSync(result.lock as RedactableLockPayload)
    }
  }
  return NextResponse.json({ ok: true, released: true, lock })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Record Locks',
  summary: 'Force release record lock',
  methods: {
    POST: {
      summary: 'Force release lock owned by another user',
      requestBody: {
        contentType: 'application/json',
        schema: recordLockForceReleaseSchema,
      },
      responses: [
        { status: 200, description: 'Force release result', schema: recordLockForceReleaseResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid payload', schema: recordLockErrorSchema },
        { status: 401, description: 'Unauthorized', schema: recordLockErrorSchema },
        { status: 403, description: 'Missing permission or organization scope denied', schema: recordLockErrorSchema },
        { status: 404, description: 'Target record not found or not readable', schema: recordLockErrorSchema },
        { status: 409, description: 'No releasable lock', schema: recordLockErrorSchema },
      ],
    },
  },
}
