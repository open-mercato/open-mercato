import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveSingleOrganizationIdOrDeny } from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { PackingTask, PackingTaskLine } from '../../../data/entities'

const logger = createLogger('wms')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['wms.view'] },
}

const paramsSchema = z.object({
  id: z.string().uuid(),
})

const lineSchema = z.object({
  id: z.string().uuid(),
  pickTaskId: z.string().uuid(),
  catalogVariantId: z.string().uuid(),
  lotId: z.string().uuid().nullable(),
  serialNumber: z.string().nullable(),
  quantityPicked: z.string(),
  quantityPacked: z.string(),
})

const detailSchema = z.object({
  id: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  pickWaveId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  salesOrderId: z.string().uuid(),
  salesShipmentId: z.string().uuid().nullable(),
  packLocationId: z.string().uuid(),
  status: z.string(),
  labelStatus: z.string(),
  labelRequestId: z.string().uuid().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lines: z.array(lineSchema),
})

function relationId(value: { id?: string } | string | null | undefined): string | null {
  if (typeof value === 'string') return value
  return typeof value?.id === 'string' ? value.id : null
}

function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return '0'
}

function timestamp(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) return value.toISOString()
  return typeof value === 'string' ? value : null
}

export async function GET(request: Request, routeContext: { params: { id: string } }) {
  try {
    const paramsResult = paramsSchema.safeParse(routeContext.params)
    const { translate } = await resolveTranslations()
    if (!paramsResult.success) {
      return NextResponse.json(
        { error: translate('wms.errors.validationFailed', 'Validation failed'), details: paramsResult.error.issues },
        { status: 400 },
      )
    }
    const container = await createRequestContainer()
    const auth = await getAuthFromRequest(request)
    if (!auth?.tenantId) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }
    const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
    const organizationId = resolveSingleOrganizationIdOrDeny(organizationScope, auth) ?? auth.orgId ?? null
    if (!organizationId) {
      throw new CrudHttpError(401, { error: translate('wms.errors.unauthorized', 'Unauthorized') })
    }
    const scope = { tenantId: auth.tenantId, organizationId }
    const em = (container.resolve('em') as EntityManager).fork()
    const task = await findOneWithDecryption(
      em,
      PackingTask,
      { id: paramsResult.data.id, deletedAt: null },
      undefined,
      scope,
    )
    if (!task) throw new CrudHttpError(404, { error: 'Packing task not found.' })
    const pickWaveId = relationId(task.pickWave)
    const warehouseId = relationId(task.warehouse)
    if (!pickWaveId || !warehouseId) throw new CrudHttpError(404, { error: 'Packing task not found.' })
    const lines = await findWithDecryption(
      em,
      PackingTaskLine,
      { packingTask: task.id, organizationId, deletedAt: null },
      undefined,
      scope,
    )
    const body = detailSchema.parse({
      id: task.id,
      organizationId: task.organizationId,
      tenantId: task.tenantId,
      pickWaveId,
      warehouseId,
      salesOrderId: task.salesOrderId,
      salesShipmentId: task.salesShipmentId ?? null,
      packLocationId: task.packLocationId,
      status: task.status,
      labelStatus: task.labelStatus,
      labelRequestId: task.labelRequestId ?? null,
      createdAt: timestamp(task.createdAt),
      updatedAt: timestamp(task.updatedAt),
      lines: lines
        .filter((line) => line.deletedAt == null)
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((line) => ({
          id: line.id,
          pickTaskId: line.pickTaskId,
          catalogVariantId: line.catalogVariantId,
          lotId: line.lotId ?? null,
          serialNumber: line.serialNumber ?? null,
          quantityPicked: text(line.quantityPicked),
          quantityPacked: text(line.quantityPacked),
        })),
    })
    return NextResponse.json(body)
  } catch (error) {
    if (error instanceof CrudHttpError) {
      return NextResponse.json(error.body, { status: error.status })
    }
    if (error instanceof z.ZodError) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        { error: translate('wms.errors.validationFailed', 'Validation failed'), details: error.issues },
        { status: 400 },
      )
    }
    logger.error('packing task detail failed', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'wms',
      code: 'wms.packing_task_detail_failed',
    })
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('wms.errors.internalServerError', 'Internal server error') },
      { status: 500 },
    )
  }
}

const errorSchema = z.object({ error: z.string() })

export const openApi: OpenApiRouteDoc = {
  tag: 'WMS',
  summary: 'Packing task detail',
  methods: {
    GET: {
      summary: 'Get packing task',
      description: 'Returns one packing task and its lines. salesShipmentId, labelStatus, and labelRequestId are on the task.',
      responses: [{ status: 200, description: 'Packing task', schema: detailSchema }],
      errors: [
        { status: 400, description: 'Validation failed', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Packing task not found', schema: errorSchema },
      ],
    },
  },
}
