import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { buildSudoAuthScopeFromAuth } from '../../commands/sudoConfig.shared'
import type { SudoChallengeConfig } from '../../data/entities'
import { resolveAllowedFeatureOrganizationIds } from '../../lib/feature-organization-scope'
import type { SudoAuthScope } from '../../lib/sudo-config-scope'
import { isSudoRequiredError, requireSudo } from '../../lib/sudo-middleware'
import type { SudoChallengeService, SudoChallengeServiceError } from '../../services/SudoChallengeService'
import { attachTenantAndOrganizationNames } from '../_scopeNames'
import { localizeSecurityApiBody, securityApiError } from '../i18n'
import { resolveProfileOrganizationScope } from '../profile/_shared'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('security').child({ component: 'sudo' })

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>
type Auth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>

export type SudoRequestContext = {
  auth: Auth
  organizationId: string | null
  organizationScope: OrganizationScope | null
  container: RequestContainer
  commandContext: CommandRuntimeContext
  sudoChallengeService: SudoChallengeService
  scope: SudoAuthScope
}

export type ResolveSudoContextOptions = {
  validateSuperAdminSelection?: boolean
}

const SUDO_VIEW_FEATURE_SETS = [['security.sudo.view']] as const

export function buildSudoAuthScope(auth: Auth): SudoAuthScope {
  return buildSudoAuthScopeFromAuth(auth)
}

export async function resolveSudoReadScope(context: SudoRequestContext): Promise<SudoAuthScope> {
  const baseScope = context.scope
  const userId = context.auth.sub
  if (!userId) {
    return { tenantId: baseScope.tenantId, organizationId: null, isSuperAdmin: false, allowedOrganizationIds: [] }
  }
  if (await resolveIsSuperAdmin({ auth: context.auth, container: context.container })) {
    return { ...baseScope, isSuperAdmin: true }
  }
  if (!baseScope.tenantId) {
    return { tenantId: null, organizationId: null, isSuperAdmin: false, allowedOrganizationIds: [] }
  }
  const allowedOrganizationIds = await resolveAllowedFeatureOrganizationIds(
    context.container,
    userId,
    baseScope.tenantId,
    SUDO_VIEW_FEATURE_SETS,
  )
  return {
    tenantId: baseScope.tenantId,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds,
  }
}

export const sudoConfigItemSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid().nullable(),
  organizationId: z.string().uuid().nullable(),
  label: z.string().nullable(),
  targetIdentifier: z.string(),
  isEnabled: z.boolean(),
  isDeveloperDefault: z.boolean(),
  ttlSeconds: z.number().int(),
  challengeMethod: z.string(),
  configuredBy: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export function toSudoConfigResponse(config: SudoChallengeConfig) {
  return {
    id: config.id,
    tenantId: config.tenantId ?? null,
    tenantName: null as string | null,
    organizationId: config.organizationId ?? null,
    organizationName: null as string | null,
    label: config.label ?? null,
    targetIdentifier: config.targetIdentifier,
    isEnabled: config.isEnabled,
    isDeveloperDefault: config.isDeveloperDefault,
    ttlSeconds: config.ttlSeconds,
    challengeMethod: config.challengeMethod,
    configuredBy: config.configuredBy ?? null,
    createdAt: config.createdAt.toISOString(),
    updatedAt: config.updatedAt.toISOString(),
  }
}

export async function attachSudoConfigScopeNames(
  container: RequestContainer,
  configs: SudoChallengeConfig[],
): Promise<Array<ReturnType<typeof toSudoConfigResponse>>> {
  return attachTenantAndOrganizationNames(container, configs.map(toSudoConfigResponse))
}

export async function resolveSudoContext(
  req: Request,
  options?: ResolveSudoContextOptions,
): Promise<SudoRequestContext | NextResponse> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub) {
    return securityApiError(401, 'Unauthorized')
  }

  const container = await createRequestContainer()
  let resolvedScope: Awaited<ReturnType<typeof resolveProfileOrganizationScope>>
  try {
    resolvedScope = await resolveProfileOrganizationScope(container, auth, req, {
      validateSuperAdminSelection: options?.validateSuperAdminSelection,
    })
  } catch (error) {
    return await mapSudoError(error)
  }

  const scope = buildSudoAuthScope(resolvedScope.scopedAuth)
  const organizationIds = resolvedScope.organizationId
    ? [resolvedScope.organizationId]
    : (resolvedScope.organizationScope.filterIds ?? null)
  return {
    auth: resolvedScope.scopedAuth,
    organizationId: resolvedScope.organizationId,
    organizationScope: resolvedScope.organizationScope,
    container,
    commandContext: {
      container,
      auth: resolvedScope.scopedAuth,
      organizationScope: resolvedScope.organizationScope,
      selectedOrganizationId: resolvedScope.organizationId,
      organizationIds,
      request: req,
    },
    sudoChallengeService: container.resolve<SudoChallengeService>('sudoChallengeService'),
    scope,
  }
}

export async function parseSudoConfigBody<T>(req: Request, schema: z.ZodType<T>) {
  const body = await readJsonSafe<unknown>(req, {}).catch(() => ({}))
  return schema.safeParse(body)
}

export async function executeSudoConfigMutation(
  req: Request,
  context: SudoRequestContext,
  commandId: `security.sudo.config.${'create' | 'update' | 'delete'}`,
  input: unknown,
  status: 200 | 201 = 200,
): Promise<NextResponse> {
  try {
    await requireSudo(req, 'security.sudo.manage', context.commandContext)
    const operation = commandId === 'security.sudo.config.create' ? 'create'
      : commandId === 'security.sudo.config.update' ? 'update' : 'delete'
    const expectedUpdatedAt = readSudoConfigExpectedVersion(req, operation)
    const commandInput = operation === 'create' ? input : { ...input as Record<string, unknown>, expectedUpdatedAt }
    const commandBus = context.container.resolve<CommandBus>('commandBus')
    const { result } = await commandBus.execute(commandId, { input: commandInput, ctx: context.commandContext })
    return NextResponse.json(result, { status })
  } catch (error) {
    return mapSudoError(error)
  }
}

export async function mapSudoError(error: unknown): Promise<NextResponse> {
  if (isCrudHttpError(error)) {
    const body = error.body.code === OPTIMISTIC_LOCK_CONFLICT_CODE ? error.body : await localizeSecurityApiBody(error.body)
    return NextResponse.json(body, {
      status: error.status,
      ...(error.headers ? { headers: error.headers } : {}),
    })
  }
  const interceptorRejection = getCommandInterceptorHttpRejection(error)
  if (interceptorRejection) {
    return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  }
  if (isSudoRequiredError(error)) {
    return NextResponse.json(await localizeSecurityApiBody(error.body), { status: error.statusCode })
  }
  if (isSudoChallengeServiceError(error)) {
    return securityApiError(error.statusCode, error.message)
  }
  logger.error('Sudo route failure', { err: error })
  return securityApiError(500, 'Failed to process sudo request.')
}

function isSudoChallengeServiceError(error: unknown): error is SudoChallengeServiceError {
  return error instanceof Error
    && error.name === 'SudoChallengeServiceError'
    && typeof (error as Partial<SudoChallengeServiceError>).statusCode === 'number'
}

const expectedVersionSchema = z.iso.datetime({ offset: true })

export function readSudoConfigExpectedVersion(req: Request, operation: 'create' | 'update' | 'delete'): string | undefined {
  const value = req.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)
  if (value === null) return undefined
  const normalized = operation !== 'create' && value.length <= 64 && expectedVersionSchema.safeParse(value).success
    ? normalizeIsoToken(value)
    : null
  if (!normalized) throw new CrudHttpError(400, { error: 'Invalid payload' })
  return normalized
}
