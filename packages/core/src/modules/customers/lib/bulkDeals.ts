import type { AwilixContainer } from 'awilix'
import type { EntityManager as CoreEntityManager } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithCacheTenant } from '@open-mercato/cache'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import type { ProgressService, ProgressServiceContext } from '../../progress/lib/progressService'
// Eagerly register the deal command handlers into this module graph's command
// registry. The bulk workers dispatch `customers.deals.update` through the command
// bus, but command handlers became lazy-loaded (#3703): they are only reachable if
// their generated loader was registered into the SAME `@open-mercato/shared` instance
// the worker's bus reads. A queue worker runs in its own container/process and must
// not depend on that external lazy registration having reached its instance — in the
// standalone integration harness the loader registry and the worker's bus can resolve
// to different `@open-mercato/shared` instances, leaving the lazy loader unreachable
// (issue: bulk deal jobs fail with "Command handler not registered for id
// customers.deals.update"). Importing the command module here registers the handlers
// through the worker's own import graph, so the dispatch always resolves.
import '../commands/deals'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { buildAccessSubject, systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'
import { E } from '#generated/entities.ids.generated'

const logger = createLogger('customers')

export const CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE = 'customers-deals-bulk-update-stage'
export const CUSTOMERS_DEALS_BULK_UPDATE_OWNER_QUEUE = 'customers-deals-bulk-update-owner'

const queues = new Map<string, Queue<Record<string, unknown>>>()

export function getCustomersQueue(queueName: string): Queue<Record<string, unknown>> {
  const existing = queues.get(queueName)
  if (existing) return existing
  const concurrency = Math.max(
    1,
    Number.parseInt(process.env.CUSTOMERS_QUEUE_CONCURRENCY ?? '3', 10) || 3,
  )
  const created = createModuleQueue<Record<string, unknown>>(queueName, { concurrency })
  queues.set(queueName, created)
  return created
}

export type CustomersDealsBulkScope = {
  organizationId: string
  tenantId: string
  userId?: string | null
}

export type CustomersDealsBulkUpdateStageJobPayload = {
  progressJobId: string
  ids: string[]
  pipelineStageId: string
  scope: CustomersDealsBulkScope
  accessSubject?: AccessSubject
}

export type CustomersDealsBulkUpdateOwnerJobPayload = {
  progressJobId: string
  ids: string[]
  ownerUserId: string | null
  scope: CustomersDealsBulkScope
  accessSubject?: AccessSubject
}

export type CustomersDealsBulkFailedItem = {
  id: string
  message: string
}

export type CustomersDealsBulkSummary = {
  affectedCount: number
  failedCount: number
  failedItems: CustomersDealsBulkFailedItem[]
}

export class BulkDealsPreflightError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BulkDealsPreflightError'
    this.code = code
  }
}

async function verifyPipelineStageExists(
  em: CoreEntityManager,
  stageId: string,
  scope: CustomersDealsBulkScope,
): Promise<void> {
  // The `pipelineStageId` posted from the kanban is a `customer_pipeline_stages.id`
  // (the per-pipeline stage definition that `commands/deals.ts:loadPipelineStageSnapshot`
  // also reads). It is NOT a `customer_dictionary_entries.id` — those entries are a
  // per-tenant dictionary used to centralize stage colours/icons by normalized label.
  const rows = await em.getConnection().execute<Array<{ id: string }>>(
    `SELECT id FROM customer_pipeline_stages
       WHERE id = ?
         AND tenant_id = ?
         AND organization_id = ?
       LIMIT 1`,
    [stageId, scope.tenantId, scope.organizationId],
  )
  if (rows.length === 0) {
    throw new BulkDealsPreflightError(
      'pipeline_stage_not_found',
      `Pipeline stage ${stageId} does not exist in this tenant`,
    )
  }
}

const BULK_CACHE_ALIASES = ['customers.deals']

export const BULK_DEALS_ACCESS_DENIED_MESSAGE = 'access_denied'

const API_KEY_SUBJECT_PREFIX = 'api_key:'
const BULK_DEALS_REQUIRED_FEATURES = ['customers.deals.manage']

type NormalizedBulkDealsScope = {
  organizationId: string
  tenantId: string
  userId: string | null
}

type BulkDealsRbacService = {
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
  userHasAllFeaturesWithEntityManager?: (
    em: EntityManager,
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

export function toBulkDealsProgressUserId(userId: string | null | undefined): string | null {
  if (typeof userId !== 'string') return null
  const trimmed = userId.trim()
  if (!trimmed || trimmed.startsWith(API_KEY_SUBJECT_PREFIX)) return null
  return trimmed
}

function normalizeBulkDealsScope(
  scope: CustomersDealsBulkScope | null | undefined,
): NormalizedBulkDealsScope {
  const organizationId = typeof scope?.organizationId === 'string' ? scope.organizationId.trim() : ''
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : ''
  const rawUserId = typeof scope?.userId === 'string' ? scope.userId.trim() : ''
  return {
    organizationId,
    tenantId,
    userId: rawUserId.length > 0 ? rawUserId : null,
  }
}

function parseBulkDealsAuthContext(scope: NormalizedBulkDealsScope): Exclude<AuthContext, null> | null {
  if (!scope.tenantId || !scope.organizationId || !scope.userId) return null
  if (scope.userId.startsWith(API_KEY_SUBJECT_PREFIX)) {
    const keyId = scope.userId.slice(API_KEY_SUBJECT_PREFIX.length)
    if (!keyId || keyId.includes(':') || /\s/.test(keyId)) return null
    return {
      sub: `${API_KEY_SUBJECT_PREFIX}${keyId}`,
      tenantId: scope.tenantId,
      orgId: scope.organizationId,
      isSuperAdmin: false,
      isApiKey: true,
      keyId,
    }
  }
  return {
    sub: scope.userId,
    tenantId: scope.tenantId,
    orgId: scope.organizationId,
    isSuperAdmin: false,
  }
}

function buildBulkDealsAuthContext(scope: NormalizedBulkDealsScope): Exclude<AuthContext, null> {
  if (!scope.tenantId || !scope.organizationId || !scope.userId) {
    throw new Error('[internal] Customers bulk deal update requires tenant, organization and user scope')
  }
  const auth = parseBulkDealsAuthContext(scope)
  if (!auth) {
    throw new Error('[internal] Customers bulk deal update received invalid API key subject')
  }
  return auth
}

function isCarriedAccessSubjectMatchingScope(
  carried: AccessSubject,
  auth: Exclude<AuthContext, null>,
  scope: NormalizedBulkDealsScope,
): boolean {
  if (carried.kind !== 'principal') return false
  if (carried.tenantId !== scope.tenantId) return false
  if (carried.effectiveOrganizationId !== scope.organizationId) return false
  if (!BULK_DEALS_REQUIRED_FEATURES.every((feature) => carried.requiredFeatures.includes(feature))) {
    return false
  }
  if (auth.isApiKey) {
    return typeof auth.keyId === 'string' && carried.apiKeyId === auth.keyId
  }
  return carried.userId === auth.sub && (carried.apiKeyId === null || carried.apiKeyId === undefined)
}

async function verifyBulkDealsAuthorization(
  container: AwilixContainer,
  auth: Exclude<AuthContext, null>,
): Promise<void> {
  const rbac = container.resolve('rbacService') as BulkDealsRbacService | undefined
  if (
    !rbac
    || (typeof rbac.userHasAllFeaturesWithEntityManager !== 'function'
      && typeof rbac.userHasAllFeatures !== 'function')
  ) {
    throw forbidden('Access denied')
  }

  const rbacScope = {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  }

  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    const em = container.resolve('em') as EntityManager | undefined
    if (!em || typeof em.fork !== 'function') {
      throw forbidden('Access denied')
    }
    // Fork a clean EntityManager to bypass the 5-minute RBAC cache and verify live user liveness.
    const freshEm = em.fork()
    if (!auth.isApiKey) {
      const liveUser = await findOneWithDecryption(
        freshEm,
        User,
        { id: auth.sub, deletedAt: null, isConfirmed: true },
        { fields: ['id'] },
        rbacScope,
      )
      if (!liveUser) {
        throw forbidden('Access denied')
      }
    }
    const allowed = await rbac.userHasAllFeaturesWithEntityManager(
      freshEm,
      auth.sub,
      BULK_DEALS_REQUIRED_FEATURES,
      rbacScope,
    )
    if (!allowed) {
      throw forbidden('Access denied')
    }
    return
  }

  const allowed = await rbac.userHasAllFeatures!(
    auth.sub,
    BULK_DEALS_REQUIRED_FEATURES,
    rbacScope,
  )
  if (!allowed) {
    throw forbidden('Access denied')
  }
}

export function resolveBulkDealsAccessSubject(
  scope: CustomersDealsBulkScope,
  carried?: AccessSubject | null,
): AccessSubject {
  const normalized = normalizeBulkDealsScope(scope)
  const auth = parseBulkDealsAuthContext(normalized)
  if (carried && auth && isCarriedAccessSubjectMatchingScope(carried, auth, normalized)) {
    return carried
  }
  const principal = auth
    ? buildAccessSubject({
      auth,
      requiredFeatures: BULK_DEALS_REQUIRED_FEATURES,
      effectiveOrganizationId: normalized.organizationId,
    })
    : null
  return principal ?? systemAccessSubject(normalized.tenantId || scope?.tenantId || null, 'customers-deals-bulk-update')
}

function buildCommandContext(
  scope: NormalizedBulkDealsScope,
  container: AwilixContainer,
): { commandContext: CommandRuntimeContext; auth: Exclude<AuthContext, null> } {
  const auth = buildBulkDealsAuthContext(scope)
  return {
    auth,
    commandContext: {
      container,
      auth,
      tenantId: scope.tenantId,
      organizationScope: {
        selectedId: scope.organizationId,
        filterIds: [scope.organizationId],
        allowedIds: [scope.organizationId],
        tenantId: scope.tenantId,
      },
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    },
  }
}

async function runBulkDealUpdate(params: {
  container: AwilixContainer
  progressJobId: string
  ids: string[]
  scope: NormalizedBulkDealsScope
  commandContext: CommandRuntimeContext
  accessSubject?: AccessSubject | null
  cacheSource: string
  buildBody: (id: string) => Record<string, unknown>
  logTag: string
}): Promise<CustomersDealsBulkSummary> {
  const { container, progressJobId, ids, scope, commandContext, cacheSource, buildBody, logTag } = params
  const commandBus = container.resolve('commandBus') as CommandBus
  const progressService = container.resolve('progressService') as ProgressService
  const progressContext: ProgressServiceContext = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: toBulkDealsProgressUserId(scope.userId),
  }

  await progressService.startJob(progressJobId, progressContext)
  await progressService.updateProgress(
    progressJobId,
    { totalCount: ids.length, processedCount: 0 },
    progressContext,
  )

  const updatedIds = new Set<string>()
  const failedItems: CustomersDealsBulkFailedItem[] = []
  let affectedCount = 0
  const recordAccess = createRecordReadGuard(container, () => resolveBulkDealsAccessSubject(scope, params.accessSubject))
  const readableIds = new Set(await recordAccess.filterIds(E.customers.customer_deal, ids))

  for (const [index, id] of ids.entries()) {
    if (!readableIds.has(id)) {
      failedItems.push({ id, message: BULK_DEALS_ACCESS_DENIED_MESSAGE })
      await progressService.updateProgress(
        progressJobId,
        { totalCount: ids.length, processedCount: index + 1 },
        progressContext,
      )
      continue
    }
    try {
      // `customers.deals.update` parses its input with `parseWithCustomFields(dealUpdateSchema, rawInput)`
      // and reads `parsed.id` at the top level (see commands/deals.ts). Wrapping the body in
      // `{ body: ... }` made `id` undefined and every per-deal call ZodError'd in the bulk
      // worker, so the job completed with affectedCount=0 in CI (TC-CRM-068/069).
      await commandBus.execute<Record<string, unknown>, { dealId: string }>(
        'customers.deals.update',
        {
          input: buildBody(id),
          ctx: commandContext,
          skipCacheInvalidation: true,
        },
      )
      affectedCount += 1
      updatedIds.add(id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failedItems.push({ id, message })
      logger.warn('Failed to update deal', { component: logTag, jobId: progressJobId, id, err: error })
    }

    await progressService.updateProgress(
      progressJobId,
      { totalCount: ids.length, processedCount: index + 1 },
      progressContext,
    )
  }

  await runWithCacheTenant(scope.tenantId, async () => {
    for (const id of updatedIds) {
      await invalidateCrudCache(
        container,
        'customers.deal',
        { id, organizationId: scope.organizationId, tenantId: scope.tenantId },
        scope.tenantId,
        cacheSource,
        BULK_CACHE_ALIASES,
      )
    }
  })

  const summary: CustomersDealsBulkSummary = {
    affectedCount,
    failedCount: failedItems.length,
    failedItems,
  }
  await progressService.completeJob(progressJobId, { resultSummary: summary }, progressContext)
  return summary
}

export async function bulkUpdateDealStageWithProgress(params: {
  container: AwilixContainer
  progressJobId: string
  ids: string[]
  pipelineStageId: string
  scope: CustomersDealsBulkScope
  accessSubject?: AccessSubject | null
}): Promise<CustomersDealsBulkSummary> {
  const scope = normalizeBulkDealsScope(params.scope)
  const { commandContext, auth } = buildCommandContext(scope, params.container)
  await verifyBulkDealsAuthorization(params.container, auth)
  // Pre-flight check: verify the target stage exists in the caller's tenant scope before
  // doing N per-deal command calls. An invalid stage would otherwise produce N identical
  // failures in `runBulkDealUpdate` and a noisy `failedItems` list.
  const em = params.container.resolve('em') as CoreEntityManager
  await verifyPipelineStageExists(em, params.pipelineStageId, scope)
  return runBulkDealUpdate({
    container: params.container,
    progressJobId: params.progressJobId,
    ids: params.ids,
    scope,
    commandContext,
    accessSubject: params.accessSubject,
    cacheSource: 'bulk-update-stage:customers.deals',
    logTag: 'customers.deals.bulk-update-stage',
    buildBody: (id) => ({ id, pipelineStageId: params.pipelineStageId }),
  })
}

export async function bulkUpdateDealOwnerWithProgress(params: {
  container: AwilixContainer
  progressJobId: string
  ids: string[]
  ownerUserId: string | null
  scope: CustomersDealsBulkScope
  accessSubject?: AccessSubject | null
}): Promise<CustomersDealsBulkSummary> {
  const scope = normalizeBulkDealsScope(params.scope)
  const { commandContext, auth } = buildCommandContext(scope, params.container)
  await verifyBulkDealsAuthorization(params.container, auth)
  return runBulkDealUpdate({
    container: params.container,
    progressJobId: params.progressJobId,
    ids: params.ids,
    scope,
    commandContext,
    accessSubject: params.accessSubject,
    cacheSource: 'bulk-update-owner:customers.deals',
    logTag: 'customers.deals.bulk-update-owner',
    buildBody: (id) => ({ id, ownerUserId: params.ownerUserId }),
  })
}
