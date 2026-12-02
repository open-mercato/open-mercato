import { z } from 'zod'
import { defineAiTool } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-tool-definition'
import type { AiToolDefinition, McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  DATABASE_USAGE_AUTOMATION_FEATURE,
  DATABASE_USAGE_VIEW_FEATURE,
  type DatabaseUsageAuthorizationResult,
} from './lib/authorization'
import {
  isDatabaseUsageUnavailableError,
  type DatabaseUsageService,
} from './lib/snapshotService'
import {
  DATABASE_USAGE_TOOL_DEFAULT_PAGE_SIZE,
  projectDatabaseUsageEntityDetail,
  projectDatabaseUsageEntityList,
  projectDatabaseUsageSummary,
} from './lib/toolProjection'
import { authorizeDatabaseUsageToolContext } from './lib/toolAuthorization'
import { DATABASE_USAGE_MAX_PAGE_SIZE, entityIdParamSchema } from './lib/types'

const logger = createLogger('database_usage').child({ component: 'ai-tools' })

export const DATABASE_USAGE_TOOL_REQUIRED_FEATURES = [
  DATABASE_USAGE_VIEW_FEATURE,
  DATABASE_USAGE_AUTOMATION_FEATURE,
]

export type DatabaseUsageToolError = {
  error: string
  code: 'FORBIDDEN' | 'NOT_FOUND' | 'UNAVAILABLE' | 'UNAUTHORIZED'
}

function buildAuthorizationError(
  result: Extract<DatabaseUsageAuthorizationResult, { ok: false }>,
): DatabaseUsageToolError {
  if (result.status === 404) return { error: 'Database usage module is not enabled.', code: 'NOT_FOUND' }
  if (result.status === 401) return { error: 'Authentication required.', code: 'UNAUTHORIZED' }
  return {
    error: 'Installation superadmin machine access (database_usage.automation) is required.',
    code: 'FORBIDDEN',
  }
}

async function withDatabaseUsageService<T>(
  ctx: McpToolContext,
  run: (service: DatabaseUsageService) => Promise<T>,
): Promise<T | DatabaseUsageToolError> {
  const authResult = await authorizeDatabaseUsageToolContext(ctx, [DATABASE_USAGE_VIEW_FEATURE])
  if (!authResult.ok) return buildAuthorizationError(authResult)
  try {
    const service = authResult.container.resolve<DatabaseUsageService>('databaseUsageService')
    return await run(service)
  } catch (error) {
    if (!isDatabaseUsageUnavailableError(error)) {
      logger.error('Database usage tool failed', { err: error })
      reportTelemetryError(error, { module: 'database_usage', code: 'database_usage.tool_failed' })
    }
    return { error: 'Database usage snapshot is currently unavailable.', code: 'UNAVAILABLE' }
  }
}

export const getSummaryInputSchema = z.object({})

export const listEntitiesInputSchema = z.object({
  metric: z.enum(['size', 'records']).default('size').describe('Ranking metric: allocated bytes or estimated live rows.'),
  q: z.string().trim().max(120).default('').describe('Case-insensitive filter on entity, table or module name.'),
  module: z.string().trim().max(80).default('').describe('Restrict to one module id.'),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(DATABASE_USAGE_MAX_PAGE_SIZE)
    .default(DATABASE_USAGE_TOOL_DEFAULT_PAGE_SIZE),
})

export const getEntityInputSchema = z.object({
  id: entityIdParamSchema.describe('Opaque entity id (ent_<24 hex>) from database_usage.list_entities.'),
})

const getSummaryTool = defineAiTool({
  name: 'database_usage.get_summary',
  displayName: 'Database usage summary',
  description:
    'Installation-wide PostgreSQL storage summary from the cached snapshot: database and tracked bytes, estimated rows, coverage, freshness and per-module totals. Read-only; never forces a refresh.',
  inputSchema: getSummaryInputSchema,
  requiredFeatures: DATABASE_USAGE_TOOL_REQUIRED_FEATURES,
  isMutation: false,
  tags: ['read', 'database_usage'],
  async handler(_input, ctx) {
    return withDatabaseUsageService(ctx, async (service) => {
      const overview = await service.getOverview({ metric: 'size', q: '', module: '', page: 1, pageSize: 1 })
      return projectDatabaseUsageSummary(overview)
    })
  },
})

const listEntitiesTool = defineAiTool({
  name: 'database_usage.list_entities',
  displayName: 'List entities by database usage',
  description:
    'Ranks enabled-module entities by allocated bytes or estimated live rows from the cached snapshot, with search, module filter and pagination (max 100 per page). Read-only.',
  inputSchema: listEntitiesInputSchema,
  requiredFeatures: DATABASE_USAGE_TOOL_REQUIRED_FEATURES,
  isMutation: false,
  tags: ['read', 'database_usage'],
  async handler(input, ctx) {
    const params = listEntitiesInputSchema.parse(input)
    return withDatabaseUsageService(ctx, async (service) =>
      projectDatabaseUsageEntityList(await service.getOverview(params)),
    )
  },
})

const getEntityTool = defineAiTool({
  name: 'database_usage.get_entity',
  displayName: 'Entity database usage detail',
  description:
    'Storage breakdown, row-estimate metadata and the owning module retention policy for one entity id from database_usage.list_entities. Read-only.',
  inputSchema: getEntityInputSchema,
  requiredFeatures: DATABASE_USAGE_TOOL_REQUIRED_FEATURES,
  isMutation: false,
  tags: ['read', 'database_usage'],
  async handler(input, ctx) {
    const { id } = getEntityInputSchema.parse(input)
    return withDatabaseUsageService(ctx, async (service) => {
      const detail = await service.getEntityDetail(id)
      if (!detail) return { error: 'Entity not found.', code: 'NOT_FOUND' } satisfies DatabaseUsageToolError
      return projectDatabaseUsageEntityDetail(detail)
    })
  },
})

export const aiTools: AiToolDefinition[] = [
  getSummaryTool as unknown as AiToolDefinition,
  listEntitiesTool as unknown as AiToolDefinition,
  getEntityTool as unknown as AiToolDefinition,
]

export default aiTools
