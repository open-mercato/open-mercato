import { toRouteErrorResponse } from '@open-mercato/shared/lib/crud/route-error-response'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  isReadHttpMethod,
  ORGANIZATION_SELECTION_ADJUSTED_CODE,
} from '@open-mercato/shared/lib/access/effectiveOrganization'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  assertExplicitBodyScopeMatches,
  buildCrudErrorResponse,
  normalizeScopeId,
  resolveAuthorizedSingleOrgScope,
} from '../../lib/authorizedOrgScope'
import { findUpgradeAction } from '../../lib/upgrade-actions'
import { resolveUpgradeActionScope } from '../../lib/upgrade-action-catalog'
import {
  executeUpgradeAction,
  getCurrentVersion,
  isUpgradeActionsEnabled,
  listPendingUpgradeActions,
  UpgradeActionError,
  UpgradeActionPostCommitError,
} from '../../services/upgradeActionsService'
import type { EntityManager } from '@mikro-orm/postgresql'
import { configErrorSchema } from '@open-mercato/core/modules/configs/api/openapi'
import {
  upgradeActionsListResponseSchema,
  executeUpgradeActionRequestSchema,
  executeUpgradeActionResponseSchema,
} from '../contract'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('upgrade_actions')

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['configs.manage'] },
  POST: { requireAuth: true, requireFeatures: ['configs.manage'] },
} as const

const runSchema = executeUpgradeActionRequestSchema.extend({
  actionId: z.string().trim().pipe(executeUpgradeActionRequestSchema.shape.actionId),
})

type Scope = { tenantId: string; organizationId: string }

async function resolveScope(
  req: Request,
  translate: (key: string, fallback?: string) => string,
): Promise<{
  scope: Scope
  auth: NonNullable<AuthContext>
  container: Awaited<ReturnType<typeof createRequestContainer>>
} | { error: Response }> {
  const auth = await getAuthFromRequest(req)
  if (!auth || !normalizeScopeId(auth.sub) || (!isSuperAdminAuth(auth) && !normalizeScopeId(auth.tenantId))) {
    return {
      error: Response.json(
        { error: translate('api.errors.unauthorized', 'Unauthorized') },
        { status: 401 },
      ),
    }
  }
  const container = await createRequestContainer()
  const boundRouteFeatures = getRouteFeatureContext(req)?.requireFeatures ?? []
  const alreadyFeatureChecked = boundRouteFeatures.includes('configs.manage')
  const featureContext = await resolveFeatureCheckContext({
    container,
    auth,
    request: req,
    ...(alreadyFeatureChecked ? {} : { requiredFeatures: ['configs.manage'] }),
  })
  if (featureContext.outsideScope) {
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }
  if (featureContext.adjusted && !isReadHttpMethod(req.method)) {
    throw new CrudHttpError(409, {
      error: translate(
        'api.errors.organizationSelectionAdjusted',
        'Your organization selection was adjusted. Review the page and try again.',
      ),
      code: ORGANIZATION_SELECTION_ADJUSTED_CODE,
    })
  }
  const resolved = await resolveAuthorizedSingleOrgScope({
    container,
    scope: featureContext.scope,
    auth,
    request: req,
    translate,
  })
  return {
    scope: { tenantId: resolved.tenantId, organizationId: resolved.organizationId },
    auth: resolved.scopedAuth,
    container,
  }
}

async function hasTenantWideUpgradeAuthority(
  container: Awaited<ReturnType<typeof createRequestContainer>>,
  auth: AuthContext | null,
  tenantId: string,
): Promise<boolean> {
  if (!auth?.sub) return false
  const rbac = tryResolve<RbacService>(container, 'rbacService')
  if (!rbac || typeof rbac.resolveFeatureOrganizationAccess !== 'function') return false
  const access = await rbac.resolveFeatureOrganizationAccess(auth.sub, ['configs.manage'], { tenantId })
  return access.unrestricted === true
}

function tenantScopeRequiredResponse(translate: (key: string, fallback?: string) => string): Response {
  const message = translate(
    'upgrades.tenantScopeRequired',
    'Tenant-wide configuration authority is required to apply this upgrade action.',
  )
  return Response.json(
    { error: message, code: 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED' },
    { status: 403 },
  )
}

export async function GET(req: Request) {
  if (!isUpgradeActionsEnabled()) {
    return Response.json({ version: getCurrentVersion(), actions: [] })
  }
  const { translate } = await resolveTranslations()
  try {
    const scopeResult = await resolveScope(req, translate)
    if ('error' in scopeResult) return scopeResult.error

    const { container } = scopeResult
    const em = container.resolve<EntityManager>('em')
    const version = getCurrentVersion()
    const actions = await listPendingUpgradeActions(em, { ...scopeResult.scope, version })
    const hasTenantScopedAction = actions.some((action) => resolveUpgradeActionScope(action) === 'tenant')
    const allowTenantWide = hasTenantScopedAction
      ? await hasTenantWideUpgradeAuthority(container, scopeResult.auth, scopeResult.scope.tenantId)
      : false
    const eligibleActions = allowTenantWide
      ? actions
      : actions.filter((action) => resolveUpgradeActionScope(action) !== 'tenant')
    const nextAction = eligibleActions[0]
    const payload = nextAction
      ? [{
        id: nextAction.id,
        version: nextAction.version,
        message: translate(
          nextAction.messageKey,
          'The version {{version}} has been installed. To fully use all the features from this edition please do "Install example catalog products and categories".',
          { version: nextAction.version }
        ),
        ctaLabel: translate(
          nextAction.ctaKey,
          'Install example catalog products and categories'
        ),
        successMessage: translate(
          nextAction.successKey,
          'Example catalog products and categories installed.'
        ),
        loadingLabel: nextAction.loadingKey
          ? translate(nextAction.loadingKey, 'Installing…')
          : translate('upgrades.loading', 'Installing…'),
      }]
      : []
    return Response.json({ version, actions: payload })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildCrudErrorResponse(error)
    }
    logger.error('failed to load upgrade actions', { component: 'upgrade-actions', err: error })
    return toRouteErrorResponse(error, {
      request: req,
      module: 'upgrade_actions',
      code: 'upgrade_actions.list_failed',
      translate,
      body: () => ({
        error: 'Failed to load upgrade actions',
      }),
    })
  }
}

export async function POST(req: Request) {
  if (!isUpgradeActionsEnabled()) {
    return Response.json({ error: 'Upgrade actions are disabled' }, { status: 403 })
  }
  const { translate } = await resolveTranslations()
  try {
    const scopeResult = await resolveScope(req, translate)
    if ('error' in scopeResult) return scopeResult.error

    let parsedBody: unknown
    try {
      parsedBody = await req.json()
    } catch {
      parsedBody = null
    }
    assertExplicitBodyScopeMatches(parsedBody, scopeResult.scope, translate)
    const parsed = runSchema.safeParse(parsedBody || {})
    if (!parsed.success) {
      return Response.json({ error: 'Invalid request body' }, { status: 400 })
    }

    const { container } = scopeResult
    const version = getCurrentVersion()

    const definition = findUpgradeAction(parsed.data.actionId, version)
    const requiresTenantWide = definition ? resolveUpgradeActionScope(definition) === 'tenant' : false
    const allowTenantWide = requiresTenantWide
      ? await hasTenantWideUpgradeAuthority(container, scopeResult.auth, scopeResult.scope.tenantId)
      : false
    if (requiresTenantWide && !allowTenantWide) {
      return tenantScopeRequiredResponse(translate)
    }

    const result = await executeUpgradeAction(container, {
      actionId: parsed.data.actionId,
      tenantId: scopeResult.scope.tenantId,
      organizationId: scopeResult.scope.organizationId,
      version,
      allowTenantWide,
    })
    const successMessage = translate(
      result.action.successKey,
      'Example catalog products and categories installed.'
    )
    return Response.json({
      status: result.status,
      message: successMessage,
      version,
    })
  } catch (error) {
    if (isCrudHttpError(error)) {
      return buildCrudErrorResponse(error)
    }
    if (error instanceof UpgradeActionError && error.code === 'UPGRADE_ACTION_TENANT_SCOPE_REQUIRED') {
      return tenantScopeRequiredResponse(translate)
    }
    if (error instanceof UpgradeActionPostCommitError) {
      logger.error('upgrade action committed but a post-commit step failed', { component: 'upgrade-actions', actionId: error.action.id, err: error.failures[0] })
      return Response.json({
        status: 'completed',
        message: translate(error.action.successKey, 'Example catalog products and categories installed.'),
        version: getCurrentVersion(),
      })
    }
    logger.error('failed to execute upgrade action', { component: 'upgrade-actions', err: error })
    return toRouteErrorResponse(error, {
      request: req,
      module: 'upgrade_actions',
      code: 'upgrade_actions.execute_failed',
      translate,
      body: () => ({
        error: translate('upgrades.runFailed', 'We could not run this upgrade action.'),
        details: null,
      }),
    })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Upgrade Actions',
  summary: 'Upgrade actions management',
  methods: {
    GET: {
      summary: 'List pending upgrade actions',
      description: 'Returns a list of pending upgrade actions for the current version. These are one-time setup tasks that need to be executed after upgrading to a new version. Requires organization and tenant context.',
      responses: [
        { status: 200, description: 'List of pending upgrade actions', schema: upgradeActionsListResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing organization or tenant context', schema: configErrorSchema },
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Unauthorized organization scope', schema: configErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: configErrorSchema },
        { status: 500, description: 'Failed to load upgrade actions', schema: configErrorSchema },
      ],
    },
    POST: {
      summary: 'Execute upgrade action',
      description: 'Executes a specific upgrade action by ID. Typically used for one-time setup tasks like seeding example data after version upgrade. Returns execution status and localized success message.',
      requestBody: {
        contentType: 'application/json',
        schema: executeUpgradeActionRequestSchema,
      },
      responses: [
        { status: 200, description: 'Upgrade action executed successfully', schema: executeUpgradeActionResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid request body or missing context', schema: configErrorSchema },
        { status: 401, description: 'Unauthorized', schema: configErrorSchema },
        { status: 403, description: 'Upgrade actions are disabled, unauthorized organization scope, or require tenant-wide authority', schema: configErrorSchema },
        { status: 409, description: 'Organization selection was adjusted for this request', schema: configErrorSchema },
        { status: 422, description: 'Selected organization is no longer available', schema: configErrorSchema },
        { status: 500, description: 'Failed to execute upgrade action', schema: configErrorSchema },
      ],
    },
  },
}
