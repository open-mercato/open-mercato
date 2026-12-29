import { z } from 'zod'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { resolveCrudRecordId } from '@open-mercato/shared/lib/api/scoped'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ScheduledJob } from '../../data/entities.js'
import { readScheduledJobOptimisticLockUpdatedAt } from '../../lib/optimisticLockReader.js'
import {
  scheduleCreateSchema,
  scheduleUpdateSchema,
  scheduleDeleteSchema,
  scheduleListQuerySchema,
} from '../../data/validators.js'
import { buildSchedulerJobsFilters } from './buildFilters.js'
import { resolveScopedSchedulerOrganizationId } from '../../lib/scheduleAccess.js'
import {
  createSchedulerCrudOpenApi,
  createPagedListResponseSchema,
  defaultOkResponseSchema,
} from '../openapi.js'

registerOptimisticLockReaders({
  'scheduler.job': readScheduledJobOptimisticLockUpdatedAt,
})

const rawBodySchema = z.object({}).passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['scheduler.jobs.view'] },
  POST: { requireAuth: true, requireFeatures: ['scheduler.jobs.manage'] },
  PUT: { requireAuth: true, requireFeatures: ['scheduler.jobs.manage'] },
  DELETE: { requireAuth: true, requireFeatures: ['scheduler.jobs.manage'] },
}

export const metadata = routeMetadata

const crud = makeCrudRoute({
  metadata: routeMetadata,
  orm: {
    entity: ScheduledJob,
    idField: 'id',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'scheduler:scheduled_job' },
  list: {
    entityId: 'scheduler:scheduled_job',
    schema: scheduleListQuerySchema,
    fields: [
      'id',
      'name',
      'description',
      'scope_type',
      'organization_id',
      'tenant_id',
      'schedule_type',
      'schedule_value',
      'timezone',
      'target_type',
      'target_queue',
      'target_command',
      'target_payload',
      'require_feature',
      'is_enabled',
      'last_run_at',
      'next_run_at',
      'source_type',
      'source_module',
      'created_at',
      'updated_at',
    ],
    sortFieldMap: {
      name: 'name',
      nextRunAt: 'next_run_at',
      lastRunAt: 'last_run_at',
      createdAt: 'created_at',
    },
    omitAutomaticTenantOrgScope: true,
    transformItem: (item: Record<string, unknown>) => {
      if (!item) return item
      return {
        id: item.id,
        name: item.name,
        description: item.description,
        scopeType: item.scope_type,
        organizationId: item.organization_id,
        tenantId: item.tenant_id,
        scheduleType: item.schedule_type,
        scheduleValue: item.schedule_value,
        timezone: item.timezone,
        targetType: item.target_type,
        targetQueue: item.target_queue,
        targetCommand: item.target_command,
        targetPayload: item.target_payload,
        requireFeature: item.require_feature,
        isEnabled: item.is_enabled,
        lastRunAt: item.last_run_at,
        nextRunAt: item.next_run_at,
        sourceType: item.source_type,
        sourceModule: item.source_module,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
      }
    },
    buildFilters: buildSchedulerJobsFilters,
  },
  actions: {
    create: {
      commandId: 'scheduler.jobs.create',
      schema: rawBodySchema,
      mapInput: async ({ raw, ctx }) => {
        // Auto-populate organizationId and tenantId based on scopeType
        const scopeType = raw.scopeType
        let organizationId = raw.organizationId
        let tenantId = raw.tenantId
        
        if (scopeType === 'system') {
          // System scope requires super-admin. Use the immutable `isSuperAdmin`
          // flag (derived from RoleAcl/UserAcl) — never compare role names, which
          // are tenant-mutable and spoofable.
          if (ctx.auth?.isSuperAdmin !== true) {
            throw new CrudHttpError(403, { error: 'System-scoped schedules require superadmin privileges' })
          }
          // System scope: no org/tenant
          organizationId = null
          tenantId = null
        } else if (scopeType === 'organization') {
          // Organization scope: use resolved authorized organization (never an excluded home orgId)
          organizationId = resolveScopedSchedulerOrganizationId(ctx)
          tenantId = ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
          if (!organizationId) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(400, {
              error: translate('scheduler.error.organization_scope_required', 'Organization scope is required to create an organization-scoped schedule'),
            })
          }
        } else if (scopeType === 'tenant') {
          // Tenant scope requires unrestricted tenant organization scope (SCH-02)
          if (!isUnrestrictedOrganizationScope({
            isSuperAdmin: ctx.auth?.isSuperAdmin === true,
            allowedOrganizationIds: ctx.organizationScope?.allowedIds,
          })) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(403, {
              error: translate('scheduler.error.tenant_scope_required', 'Tenant-scoped schedules require unrestricted organization access'),
            })
          }
          organizationId = null
          tenantId = ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null
        }
        
        const parsed = scheduleCreateSchema.parse({
          ...raw,
          organizationId,
          tenantId,
        })
        return parsed
      },
      response: ({ result }) => ({
        id: result?.id ?? null,
      }),
      status: 201,
    },
    update: {
      commandId: 'scheduler.jobs.update',
      schema: rawBodySchema,
      mapInput: async ({ raw }) => {
        const parsed = scheduleUpdateSchema.parse(raw)
        return parsed
      },
      response: () => ({ ok: true }),
    },
    delete: {
      commandId: 'scheduler.jobs.delete',
      schema: rawBodySchema,
      mapInput: async ({ parsed, ctx }) => {
        const { translate } = await resolveTranslations()
        const id = resolveCrudRecordId(parsed, ctx, translate)
        if (!id) {
          throw new CrudHttpError(400, { 
            error: translate('scheduler.errors.id_required', 'Schedule id is required') 
          })
        }
        return { id }
      },
      response: () => ({ ok: true }),
    },
  },
})

export const { GET, POST, PUT, DELETE } = crud

// Response schemas
const scheduledJobListItemSchema = z.object({
  id: z.guid(),
  name: z.string(),
  description: z.string().nullable(),
  scopeType: z.enum(['system', 'organization', 'tenant']),
  organizationId: z.string().uuid().nullable(),
  tenantId: z.string().uuid().nullable(),
  scheduleType: z.enum(['cron', 'interval']),
  scheduleValue: z.string(),
  timezone: z.string(),
  targetType: z.enum(['queue', 'command']),
  targetQueue: z.string().nullable(),
  targetCommand: z.string().nullable(),
  targetPayload: z.record(z.string(), z.unknown()).nullable(),
  requireFeature: z.string().nullable(),
  isEnabled: z.boolean(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  sourceType: z.enum(['user', 'module']),
  sourceModule: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

// OpenAPI specification
export const openApi = createSchedulerCrudOpenApi({
  resourceName: 'ScheduledJob',
  pluralName: 'ScheduledJobs',
  querySchema: scheduleListQuerySchema,
  listResponseSchema: createPagedListResponseSchema(scheduledJobListItemSchema),
  create: {
    schema: scheduleCreateSchema,
    description: 'Creates a new scheduled job with cron or interval-based scheduling.',
  },
  update: {
    schema: scheduleUpdateSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Updates an existing scheduled job by ID.',
  },
  del: {
    schema: scheduleDeleteSchema,
    responseSchema: defaultOkResponseSchema,
    description: 'Deletes a scheduled job by ID.',
  },
})
