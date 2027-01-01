import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCrudRecordId, parseScopedCommandInput } from '@open-mercato/shared/lib/api/scoped'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE } from '@open-mercato/shared/lib/auth/organizationScope'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { PlannerAvailabilityRuleSet } from '../data/entities'
import { plannerAvailabilityRuleSetCreateSchema, plannerAvailabilityRuleSetUpdateSchema } from '../data/validators'
import {
  hasExplicitBodyOrganizationId,
  resolveAuthorizedPlannerCrudWriteScope,
} from '../lib/authorizedOrgScope'
import { E } from '#generated/entities.ids.generated'
import { createPlannerCrudOpenApi, createPagedListResponseSchema, defaultOkResponseSchema } from './openapi'

const logger = createLogger('planner').child({ component: 'availability-rule-sets' })

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['planner.view'] },
  POST: { requireAuth: true, requireFeatures: ['planner.manage_availability'] },
  PUT: { requireAuth: true, requireFeatures: ['planner.manage_availability'] },
  DELETE: { requireAuth: true, requireFeatures: ['planner.manage_availability'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()

const listSchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    ids: z.string().optional(),
    search: z.string().optional(),
    sortField: z.string().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .passthrough()

const parseIds = (value?: string) => {
  if (!value) return []
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: PlannerAvailabilityRuleSet,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: E.planner.planner_availability_rule_set },
  list: {
    schema: listSchema,
    entityId: E.planner.planner_availability_rule_set,
    fields: [
      'id',
      'organization_id',
      'tenant_id',
      'name',
      'description',
      'timezone',
      'created_at',
      'updated_at',
    ],
    decorateCustomFields: { entityIds: [E.planner.planner_availability_rule_set] },
    sortFieldMap: {
      name: 'name',
      timezone: 'timezone',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    buildFilters: async (query) => {
      const filters: Record<string, unknown> = {}
      const ids = parseIds(query.ids)
      if (ids.length) {
        filters.id = { $in: ids }
      }
      if (query.search) {
        const term = query.search.trim()
        if (term.length) {
          const like = `%${escapeLikePattern(term)}%`
          filters.name = { $ilike: like }
        }
      }
      return filters
    },
  },
  actions: {
    create: {
      commandId: 'planner.availability-rule-sets.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const writeScope = resolveAuthorizedPlannerCrudWriteScope(ctx, translate, {
          allowSuperAdminUnselected: true,
        })
        if (!writeScope.organizationId && !hasExplicitBodyOrganizationId(raw)) {
          throw new CrudHttpError(400, {
            error: translate('planner.availability.errors.organizationRequired', 'Organization context is required'),
            code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
          })
        }
        const input = parseScopedCommandInput(
          plannerAvailabilityRuleSetCreateSchema,
          raw ?? {},
          writeScope.ctx,
          translate,
        )
        const selectedOrganizationId = writeScope.organizationId
        if (input.organizationId !== selectedOrganizationId) {
          const userId = writeScope.ctx.auth?.sub ?? null
          let allowed = false
          if (userId) {
            try {
              const rbac = writeScope.ctx.container.resolve<RbacService | undefined>('rbacService', { allowUnregistered: true })
              if (rbac?.userHasAllFeatures) {
                allowed = (await rbac.userHasAllFeatures(
                  userId,
                  ['planner.manage_availability'],
                  { tenantId: input.tenantId, organizationId: input.organizationId },
                )) === true
              } else {
                logger.warn('Planner availability rule-set feature check unavailable; denying', { userId })
                getTelemetryRuntime()?.reportError(
                  new Error('[internal] planner_availability_rbac_unavailable'),
                  { module: 'planner', code: 'planner.availability_access_check_failed' },
                )
              }
            } catch (err) {
              logger.warn('Planner availability rule-set feature check failed; denying', { err, userId })
              getTelemetryRuntime()?.reportError(err, { module: 'planner', code: 'planner.availability_access_check_failed' })
            }
          }
          if (!allowed) {
            throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
          }
        }
        return input
      },
      response: ({ result }) => ({ id: result?.ruleSetId ?? null }),
      status: 201,
    },
    update: {
      commandId: 'planner.availability-rule-sets.update',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        const { translate } = await resolveTranslations()
        const writeScope = resolveAuthorizedPlannerCrudWriteScope(ctx, translate, {
          allowSuperAdminUnselected: true,
        })
        return parseScopedCommandInput(
          plannerAvailabilityRuleSetUpdateSchema,
          raw ?? {},
          writeScope.ctx,
          translate,
          { requireOrganization: writeScope.organizationId !== null },
        )
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'planner.availability-rule-sets.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        resolveAuthorizedPlannerCrudWriteScope(ctx, translate, {
          allowSuperAdminUnselected: true,
        })
        const id = resolveCrudRecordId(parsed, ctx, translate)
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const GET = crud.GET
export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

const availabilityRuleSetListItemSchema = z.object({
  id: z.string().uuid().nullable().optional(),
  organization_id: z.string().uuid().nullable().optional(),
  tenant_id: z.string().uuid().nullable().optional(),
  name: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
})

export const openApi = createPlannerCrudOpenApi({
  resourceName: 'Availability rule set',
  pluralName: 'Availability rule sets',
  querySchema: listSchema,
  listResponseSchema: createPagedListResponseSchema(availabilityRuleSetListItemSchema),
  create: {
    schema: plannerAvailabilityRuleSetCreateSchema,
    description: 'Creates a reusable availability rule set.',
  },
  update: {
    schema: plannerAvailabilityRuleSetUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates an availability rule set by id.',
  },
  del: {
    schema: z.object({ id: z.string().uuid() }),
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes an availability rule set by id.',
  },
})
