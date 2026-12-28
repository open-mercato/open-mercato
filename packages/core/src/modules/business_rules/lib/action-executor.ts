import { fetchWithApiKeyVerificationRetry } from '@open-mercato/shared/lib/auth/apiKeyVerificationFetch'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isPrivateUrl } from '@open-mercato/shared/lib/network'
import { replaceBracedTokens } from '@open-mercato/shared/lib/string/bracedTokens'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EvaluationContext } from './expression-evaluator'
import { resolveSpecialValue } from './value-resolver'
import {
  canActorUseOpenMercatoApiKeyProfile,
  findCurrentOpenMercatoEndpointOption,
  findOpenMercatoEndpointOption,
  resolveOpenMercatoApiKeyProfile,
} from './openmercato-call-options'
import type { RbacService } from '../../auth/services/rbacService'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { OpenMercatoEndpointOption } from './openmercato-call-options-types'
import {
  isSessionBoundApiKey,
  resolveApiKeyRoleIds,
  resolveVerifiedSessionKeyUserId,
} from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import {
  buildRuleTriggerHeaders,
  checkAndRecordOpenMercatoCallRateLimit,
  getCurrentRuleTriggerChain,
  runWithRuleTriggerChain,
  type RuleTriggerChainState,
  type TriggerGuardCache,
  validateRuleTriggerGuard,
} from './trigger-guard'

const logger = createLogger('business_rules').child({ component: 'action-executor' })

/**
 * Action definition
 */
export interface Action {
  type: string
  config?: Record<string, any>
}

/**
 * Runtime dependencies for action execution.
 * Kept strictly separate from template interpolation data so internal DI
 * services (`em`, `rbacService`, etc.) can never be accessed via `{{...}}`.
 */
export interface ActionExecutionDeps {
  em?: PostgreSqlEntityManager
  openMercatoEndpointOptions?: OpenMercatoEndpointOption[]
  ruleAuthorId?: string | null
  rbacService?: RbacService
  signal?: AbortSignal
  triggerChain?: RuleTriggerChainState
  cache?: TriggerGuardCache | null
}

/**
 * Action execution context
 */
export interface ActionContext extends EvaluationContext {
  entityType?: string
  entityId?: string
  eventType?: string
  data?: any
  ruleId?: string
  ruleName?: string
  tenantId?: string
  organizationId?: string
  executedBy?: string | null
  /** @deprecated earliest-removal=0.14.0 Pass runtime dependencies via the `deps` parameter of `executeActions`/`executeAction`. */
  em?: PostgreSqlEntityManager
  /** @deprecated earliest-removal=0.14.0 Pass runtime dependencies via the `deps` parameter of `executeActions`/`executeAction`. */
  openMercatoEndpointOptions?: OpenMercatoEndpointOption[]
  /** @deprecated earliest-removal=0.14.0 Pass runtime dependencies via the `deps` parameter of `executeActions`/`executeAction`. */
  ruleAuthorId?: string | null
  /** @deprecated earliest-removal=0.14.0 Pass runtime dependencies via the `deps` parameter of `executeActions`/`executeAction`. */
  rbacService?: RbacService
  [key: string]: any
}

/**
 * Construct an allowlisted plain-data template context for `{{...}}` interpolation.
 * Only explicitly permitted data fields are copied; live services (`em`, `rbacService`,
 * containers, etc.) are never exposed to rule templates.
 */
export function buildSafeTemplateContext(context: ActionContext): EvaluationContext {
  return {
    data: context.data,
    user: context.user,
    tenant: context.tenant,
    organization: context.organization,
    entityType: context.entityType,
    entityId: context.entityId,
    eventType: context.eventType,
    ruleId: context.ruleId,
    ruleName: context.ruleName,
    today: context.today,
    now: context.now,
  }
}

function sanitizeHttpHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7E]/gu, (char) => {
    try {
      return encodeURIComponent(char)
    } catch {
      return '%EF%BF%BD'
    }
  })
}

function validateWebhookRuntimeUrl(rawUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('CALL_WEBHOOK action requires a valid HTTP(S) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`CALL_WEBHOOK action only allows http and https URLs, got: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('CALL_WEBHOOK action URL must not include embedded credentials')
  }
  if (isPrivateUrl(rawUrl)) {
    throw new Error('CALL_WEBHOOK action refused: private, loopback, or link-local hosts are not allowed')
  }
}

/**
 * Specific action result types
 */
export interface AllowTransitionResult {
  type: 'ALLOW_TRANSITION'
  allowed: true
  message: string
}

export interface BlockTransitionResult {
  type: 'BLOCK_TRANSITION'
  allowed: false
  message: string
}

export interface LogResult {
  type: 'LOG'
  level: string
  message: string
  timestamp: string
}

export interface ShowErrorResult {
  type: 'SHOW_ERROR'
  severity: 'error'
  message: string
}

export interface ShowWarningResult {
  type: 'SHOW_WARNING'
  severity: 'warning'
  message: string
}

export interface ShowInfoResult {
  type: 'SHOW_INFO'
  severity: 'info'
  message: string
}

export interface NotifyResult {
  type: 'NOTIFY'
  recipients: string[]
  subject: string
  message: string
  template?: string
}

export interface SetFieldResult {
  type: 'SET_FIELD'
  field: string
  value: any
}

export interface CallWebhookResult {
  type: 'CALL_WEBHOOK'
  url: string
  method: string
  headers: Record<string, any>
  body?: any
  status: 'pending'
}

export interface CallOpenMercatoResult {
  type: 'CALL_OPEN_MERCATO'
  endpoint: string
  method: string
  apiKeyId: string
  status: number
  statusText: string
  body: any
  authenticated: true
  tenantId: string
  organizationId: string
}

export interface EmitEventResult {
  type: 'EMIT_EVENT'
  event: string
  payload: Record<string, any>
}

/**
 * Union type of all action results
 */
export type ActionHandlerResult =
  | AllowTransitionResult
  | BlockTransitionResult
  | LogResult
  | ShowErrorResult
  | ShowWarningResult
  | ShowInfoResult
  | NotifyResult
  | SetFieldResult
  | CallWebhookResult
  | CallOpenMercatoResult
  | EmitEventResult

/**
 * Action execution result
 */
export interface ActionResult {
  action: Action
  success: boolean
  result?: ActionHandlerResult
  error?: string
  executionTime: number
}

/**
 * Action execution outcome (aggregated results)
 */
export interface ActionExecutionOutcome {
  success: boolean
  results: ActionResult[]
  totalTime: number
  errors?: string[]
}

/**
 * Execute multiple actions in sequence
 */
export async function executeActions(
  actions: Action[],
  context: ActionContext,
  deps?: ActionExecutionDeps,
): Promise<ActionExecutionOutcome> {
  const startTime = Date.now()
  const results: ActionResult[] = []
  const errors: string[] = []

  for (const action of actions) {
    if (deps?.signal?.aborted) {
      const abortMessage = deps.signal.reason instanceof Error
        ? deps.signal.reason.message
        : 'Action execution aborted'
      errors.push(`Action ${action.type}: ${abortMessage}`)
      results.push({
        action,
        success: false,
        error: abortMessage,
        executionTime: 0,
      })
      break
    }

    try {
      const result = await executeAction(action, context, deps)
      results.push(result)

      if (result.error) {
        errors.push(`Action ${action.type}: ${result.error}`)
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      errors.push(`Action ${action.type}: ${errorMessage}`)

      results.push({
        action,
        success: false,
        error: errorMessage,
        executionTime: 0,
      })
    }
  }

  const totalTime = Date.now() - startTime

  return {
    success: results.every((r) => r.success),
    results,
    totalTime,
    errors: errors.length > 0 ? errors : undefined,
  }
}

/**
 * Execute a single action
 */
export async function executeAction(
  action: Action,
  context: ActionContext,
  deps?: ActionExecutionDeps,
): Promise<ActionResult> {
  const startTime = Date.now()

  try {
    if (deps?.signal?.aborted) {
      throw deps.signal.reason instanceof Error
        ? deps.signal.reason
        : new Error('Action execution aborted')
    }
    const handler = getActionHandler(action.type)
    const result = await handler(action, context, deps)

    const executionTime = Date.now() - startTime

    return {
      action,
      success: true,
      result,
      executionTime,
    }
  } catch (error) {
    const executionTime = Date.now() - startTime
    const errorMessage = error instanceof Error ? error.message : String(error)

    return {
      action,
      success: false,
      error: errorMessage,
      executionTime,
    }
  }
}

/**
 * Action handler function type
 */
type ActionHandler = (
  action: Action,
  context: ActionContext,
  deps?: ActionExecutionDeps,
) => Promise<ActionHandlerResult>

/**
 * Get action handler by type
 */
function getActionHandler(actionType: string): ActionHandler {
  const handlers: Record<string, ActionHandler> = {
    ALLOW_TRANSITION: handleAllowTransition,
    BLOCK_TRANSITION: handleBlockTransition,
    LOG: handleLog,
    SHOW_ERROR: handleShowError,
    SHOW_WARNING: handleShowWarning,
    SHOW_INFO: handleShowInfo,
    NOTIFY: handleNotify,
    SET_FIELD: handleSetField,
    CALL_WEBHOOK: handleCallWebhook,
    CALL_OPEN_MERCATO: handleCallOpenMercato,
    EMIT_EVENT: handleEmitEvent,
  }

  const handler = handlers[actionType]

  if (!handler) {
    throw new Error(`Unknown action type: ${actionType}`)
  }

  return handler
}

/**
 * ALLOW_TRANSITION action handler
 */
async function handleAllowTransition(
  action: Action,
  context: ActionContext
): Promise<AllowTransitionResult> {
  return {
    type: 'ALLOW_TRANSITION',
    allowed: true,
    message: interpolateMessage(action.config?.message || 'Transition allowed', context),
  }
}

/**
 * BLOCK_TRANSITION action handler
 */
async function handleBlockTransition(
  action: Action,
  context: ActionContext
): Promise<BlockTransitionResult> {
  return {
    type: 'BLOCK_TRANSITION',
    allowed: false,
    message: interpolateMessage(action.config?.message || 'Transition blocked', context),
  }
}

/**
 * LOG action handler
 */
async function handleLog(action: Action, context: ActionContext): Promise<LogResult> {
  const level = action.config?.level || 'info'
  const message = interpolateMessage(action.config?.message || '', context)

  return {
    type: 'LOG',
    level,
    message,
    timestamp: new Date().toISOString(),
  }
}

/**
 * SHOW_ERROR action handler
 */
async function handleShowError(action: Action, context: ActionContext): Promise<ShowErrorResult> {
  const message = interpolateMessage(action.config?.message || '', context)

  return {
    type: 'SHOW_ERROR',
    severity: 'error',
    message,
  }
}

/**
 * SHOW_WARNING action handler
 */
async function handleShowWarning(
  action: Action,
  context: ActionContext
): Promise<ShowWarningResult> {
  const message = interpolateMessage(action.config?.message || '', context)

  return {
    type: 'SHOW_WARNING',
    severity: 'warning',
    message,
  }
}

/**
 * SHOW_INFO action handler
 */
async function handleShowInfo(action: Action, context: ActionContext): Promise<ShowInfoResult> {
  const message = interpolateMessage(action.config?.message || '', context)

  return {
    type: 'SHOW_INFO',
    severity: 'info',
    message,
  }
}

/**
 * NOTIFY action handler
 */
async function handleNotify(action: Action, context: ActionContext): Promise<NotifyResult> {
  const rawRecipients = action.config?.recipients
  const message = interpolateMessage(action.config?.message || '', context)
  const subject = interpolateMessage(action.config?.subject || '', context)
  const template = action.config?.template

  if (rawRecipients !== undefined && !Array.isArray(rawRecipients)) {
    throw new Error('NOTIFY action requires recipients to be an array')
  }

  const recipients = (rawRecipients ?? [])
    .map((entry: unknown) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry: string) => entry.length > 0)

  if (recipients.length === 0) {
    throw new Error('NOTIFY action requires at least one recipient')
  }

  return {
    type: 'NOTIFY',
    recipients,
    subject,
    message,
    template,
  }
}

/**
 * SET_FIELD action handler
 */
async function handleSetField(action: Action, context: ActionContext): Promise<SetFieldResult> {
  const field = action.config?.field
  const value = resolveValue(action.config?.value, context)

  if (!field) {
    throw new Error('SET_FIELD action requires a field name')
  }

  if (typeof field !== 'string' || field.trim() === '') {
    throw new Error('SET_FIELD action requires a non-empty field name')
  }

  return {
    type: 'SET_FIELD',
    field,
    value,
  }
}

/**
 * CALL_WEBHOOK action handler
 */
async function handleCallWebhook(
  action: Action,
  context: ActionContext
): Promise<CallWebhookResult> {
  const url = interpolateMessage(action.config?.url || '', context).trim()
  const method = action.config?.method || 'POST'
  const headers = action.config?.headers || {}
  const body = action.config?.body

  if (!url) {
    throw new Error('CALL_WEBHOOK action requires a non-empty URL')
  }

  validateWebhookRuntimeUrl(url)

  const validMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
  if (!validMethods.includes(method.toUpperCase())) {
    throw new Error(
      `CALL_WEBHOOK action requires a valid HTTP method (${validMethods.join(', ')})`
    )
  }

  return {
    type: 'CALL_WEBHOOK',
    url,
    method: method.toUpperCase(),
    headers,
    body,
    status: 'pending',
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const API_KEY_ACTOR_PREFIX = 'api_key:'

async function resolveFallbackRbacService(): Promise<{
  rbacService: RbacService
  dispose: () => Promise<void>
}> {
  const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
  const container = await createRequestContainer()
  return {
    rbacService: container.resolve('rbacService') as RbacService,
    dispose: async () => {
      if (typeof (container as { dispose?: () => Promise<void> | void }).dispose === 'function') {
        await (container as { dispose: () => Promise<void> | void }).dispose()
      }
    },
  }
}

async function translatedOpenMercatoCallError(key: string, fallback: string): Promise<Error> {
  const { resolveTranslations } = await import('@open-mercato/shared/lib/i18n/server')
  const { t } = await resolveTranslations()
  return new Error(t(key, fallback))
}

async function isActiveStaffUser(
  em: PostgreSqlEntityManager,
  userId: string,
): Promise<{ user: { id: string; tenantId?: string | null; isConfirmed?: boolean; anonymizedAt?: Date | null } } | null> {
  const { User } = await import('../../auth/data/entities')
  const user = await findOneWithDecryption(
    em,
    User,
    { id: userId, deletedAt: null },
    {},
    { tenantId: null, organizationId: null },
  )
  if (!user) return null
  if (user.isConfirmed !== true) return null
  if ((user as { anonymizedAt?: Date | null }).anonymizedAt != null) return null
  return { user }
}

async function resolveActiveRuleAuthorId(
  em: PostgreSqlEntityManager,
  authorId: string | null | undefined,
  tenantId: string,
): Promise<string | null> {
  const candidate = typeof authorId === 'string' ? authorId.trim() : ''
  if (!candidate) return null

  const { isStaffTenantActive } = await import('../../auth/lib/tenantEligibility')
  if (!(await isStaffTenantActive(em, tenantId))) return null

  if (candidate.startsWith(API_KEY_ACTOR_PREFIX)) {
    const apiKeyId = candidate.slice(API_KEY_ACTOR_PREFIX.length)
    if (!UUID_PATTERN.test(apiKeyId)) return null
    const { ApiKey } = await import('../../api_keys/data/entities')
    const key = await findOneWithDecryption(em, ApiKey, { id: apiKeyId, tenantId, deletedAt: null }, {}, { tenantId, organizationId: null })
    if (!key) return null
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null
    if (isSessionBoundApiKey(key) || Boolean(key.sessionToken)) {
      const verifiedSessionUserId = await resolveVerifiedSessionKeyUserId(em, key)
      if (!verifiedSessionUserId) return null
      const activeSessionOwner = await isActiveStaffUser(em, verifiedSessionUserId)
      if (!activeSessionOwner) return null
      return candidate
    }
    if (key.createdBy && UUID_PATTERN.test(key.createdBy)) {
      const activeCreator = await isActiveStaffUser(em, key.createdBy)
      if (!activeCreator) return null
      if (activeCreator.user.tenantId && !(await isStaffTenantActive(em, String(activeCreator.user.tenantId)))) {
        return null
      }
    }
    return candidate
  }

  if (!UUID_PATTERN.test(candidate)) return null
  const activeAuthor = await isActiveStaffUser(em, candidate)
  if (!activeAuthor) return null
  const { user } = activeAuthor
  if (user.tenantId && String(user.tenantId) === tenantId) return candidate
  if (user.tenantId && !(await isStaffTenantActive(em, String(user.tenantId)))) return null
  const { isUserEffectivelySuperAdmin } = await import('../../auth/lib/grantChecks')
  return await isUserEffectivelySuperAdmin(em, candidate) ? candidate : null
}

/**
 * CALL_OPEN_MERCATO action handler
 */
async function handleCallOpenMercato(
  action: Action,
  context: ActionContext,
  deps?: ActionExecutionDeps,
): Promise<CallOpenMercatoResult> {
  const signal = deps?.signal
  signal?.throwIfAborted()

  const endpoint = String(action.config?.endpoint ?? '').trim()
  const method = String(action.config?.method ?? '').trim().toUpperCase()
  const apiKeyId = String(action.config?.apiKeyId ?? '').trim()

  if (!endpoint) {
    throw new Error('CALL_OPEN_MERCATO action requires an endpoint')
  }
  if (!method) {
    throw new Error('CALL_OPEN_MERCATO action requires an HTTP method')
  }
  if (!apiKeyId) {
    throw new Error('CALL_OPEN_MERCATO action requires an API key profile')
  }

  const endpointOptions = deps?.openMercatoEndpointOptions ?? context.openMercatoEndpointOptions
  const endpointOption = endpointOptions
    ? findOpenMercatoEndpointOption(endpoint, method, endpointOptions)
    : await findCurrentOpenMercatoEndpointOption(endpoint, method)
  if (!endpointOption) {
    throw new Error('CALL_OPEN_MERCATO action requires a currently available /api/* endpoint')
  }

  const em = deps?.em ?? context.em
  if (!em) {
    throw new Error('CALL_OPEN_MERCATO action requires an EntityManager in action context')
  }

  const tenantId = context.tenantId ?? context.tenant?.id
  const organizationId = context.organizationId ?? context.organization?.id
  if (!tenantId || !organizationId) {
    throw new Error('CALL_OPEN_MERCATO action requires tenant and organization context')
  }

  const ruleIdForGuard = context.ruleId || 'unknown'
  const currentTriggerChain = deps?.triggerChain ?? getCurrentRuleTriggerChain()
  const triggerGuard = validateRuleTriggerGuard(currentTriggerChain, ruleIdForGuard)
  if (!triggerGuard.allowed) {
    const error = new Error(triggerGuard.message)
    logger.error('CALL_OPEN_MERCATO blocked by trigger guard', {
      reason: triggerGuard.reason,
      ruleId: ruleIdForGuard,
      depth: currentTriggerChain.depth,
      chain: currentTriggerChain.chain,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: triggerGuard.reason === 'cycle_detected'
        ? 'business_rules.trigger_cycle_detected'
        : 'business_rules.trigger_depth_exceeded',
      attributes: { ruleId: ruleIdForGuard, depth: currentTriggerChain.depth },
    })
    throw error
  }

  const rateLimit = await checkAndRecordOpenMercatoCallRateLimit(deps?.cache ?? null, {
    tenantId,
    organizationId,
    ruleId: ruleIdForGuard,
  })
  if (!rateLimit.allowed) {
    const error = new Error(
      `CALL_OPEN_MERCATO rate limit exceeded for rule ${ruleIdForGuard} (${rateLimit.limit} calls per ${rateLimit.windowMs}ms)`,
    )
    logger.error('CALL_OPEN_MERCATO blocked by rate limit', {
      ruleId: ruleIdForGuard,
      count: rateLimit.count,
      limit: rateLimit.limit,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'business_rules',
      code: 'business_rules.call_rate_limit_exceeded',
      attributes: { ruleId: ruleIdForGuard, limit: rateLimit.limit },
    })
    throw error
  }

  const apiKeyProfile = await resolveOpenMercatoApiKeyProfile(em, apiKeyId, {
    tenantId,
    organizationId,
  })
  if (!apiKeyProfile) {
    throw new Error('CALL_OPEN_MERCATO action requires an active API key profile in scope')
  }

  const roleIds = await resolveApiKeyRoleIds(em, apiKeyProfile, tenantId)
  if (roleIds.length === 0) {
    throw new Error('CALL_OPEN_MERCATO action requires an API key profile with at least one role')
  }

  const rawRuleAuthorId = deps?.ruleAuthorId !== undefined ? deps.ruleAuthorId : context.ruleAuthorId
  const ruleAuthorId = await resolveActiveRuleAuthorId(em, rawRuleAuthorId, tenantId)
  if (!ruleAuthorId) {
    throw await translatedOpenMercatoCallError(
      'business_rules.errors.openMercatoCall.executionAuthorInactive',
      'CALL_OPEN_MERCATO action refused: the rule has no active author',
    )
  }

  let fallbackDisposable: (() => Promise<void>) | null = null
  let rbacService = deps?.rbacService ?? context.rbacService
  try {
    if (!rbacService) {
      const resolved = await resolveFallbackRbacService()
      rbacService = resolved.rbacService
      fallbackDisposable = resolved.dispose
    }
    const authorCanUseProfile = await canActorUseOpenMercatoApiKeyProfile({
      em,
      rbacService,
      actorId: ruleAuthorId,
      tenantId,
      organizationId,
      apiKey: apiKeyProfile,
    })
    if (!authorCanUseProfile) {
      throw await translatedOpenMercatoCallError(
        'business_rules.errors.openMercatoCall.executionAuthorCannotGrant',
        'CALL_OPEN_MERCATO action refused: the rule author cannot grant every role of the API key profile',
      )
    }
  } finally {
    if (fallbackDisposable) {
      await fallbackDisposable()
    }
  }

  signal?.throwIfAborted()

  const { withOnetimeApiKey } = await import('../../api_keys/services/apiKeyService')
  const fullUrl = buildOpenMercatoApiUrl(endpointOption.path)
  const requestBody = method === 'GET'
    ? undefined
    : normalizeOpenMercatoRequestBody(action.config?.body, context)

  const nextChain = triggerGuard.nextState
  const triggerHeaders = buildRuleTriggerHeaders(nextChain, { tenantId, organizationId })

  return await withOnetimeApiKey(
    em,
    {
      name: `__business_rule_${context.ruleId || 'unknown'}__`,
      description: `One-time key for business rule ${context.ruleId || 'unknown'}`,
      tenantId,
      organizationId,
      roles: roleIds,
      createdBy: null,
      expiresAt: null,
    },
    async (apiKeySecret) => {
      signal?.throwIfAborted()

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `apikey ${apiKeySecret}`,
        'X-Tenant-Id': sanitizeHttpHeaderValue(tenantId),
        'X-Organization-Id': sanitizeHttpHeaderValue(organizationId),
        ...triggerHeaders,
      }
      if (context.ruleId) headers['X-Business-Rule-Id'] = sanitizeHttpHeaderValue(context.ruleId)
      if (context.ruleName) headers['X-Business-Rule-Name'] = sanitizeHttpHeaderValue(context.ruleName)
      if (context.entityType) headers['X-Business-Rule-Entity-Type'] = sanitizeHttpHeaderValue(context.entityType)
      if (context.entityId) headers['X-Business-Rule-Entity-Id'] = sanitizeHttpHeaderValue(context.entityId)

      const response = await runWithRuleTriggerChain(nextChain, () =>
        fetchWithApiKeyVerificationRetry(fullUrl, {
          method,
          headers,
          body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
          ...(signal ? { signal } : {}),
        }),
      )

      const responseBody = await parseOpenMercatoResponseBody(response)

      if (!response.ok) {
        throwOpenMercatoResponseError(response.status)
      }

      return {
        type: 'CALL_OPEN_MERCATO',
        endpoint: endpointOption.path,
        method,
        apiKeyId,
        status: response.status,
        statusText: response.statusText,
        body: responseBody,
        authenticated: true,
        tenantId,
        organizationId,
      }
    },
  )
}

/**
 * EMIT_EVENT action handler
 */
async function handleEmitEvent(action: Action, _context: ActionContext): Promise<EmitEventResult> {
  const eventName = action.config?.eventName ?? action.config?.event
  const payload = action.config?.payload || {}

  if (!eventName) {
    throw new Error('EMIT_EVENT action requires an event name')
  }

  if (typeof eventName !== 'string' || eventName.trim() === '') {
    throw new Error('EMIT_EVENT action requires a non-empty event name')
  }

  return {
    type: 'EMIT_EVENT',
    event: eventName,
    payload,
  }
}

/**
 * Interpolate message template with allowlisted plain-data context values.
 * Supports {{field}} syntax for variable substitution.
 */
export function interpolateMessage(template: string, context: ActionContext): string {
  if (!template) {
    return ''
  }

  const safeContext = buildSafeTemplateContext(context)

  return replaceBracedTokens(template, (match, path) => {
    const trimmedPath = path.trim()
    const value = resolveValue(`{{${trimmedPath}}}`, safeContext)

    if (value === undefined || value === null) {
      return match
    }

    return String(value)
  })
}

/**
 * Resolve a value from context (supports special values like {{today}}, {{user.id}}, etc.)
 */
function resolveValue(value: any, context: EvaluationContext): any {
  if (typeof value !== 'string') {
    return value
  }

  if (value.startsWith('{{') && value.endsWith('}}')) {
    return resolveSpecialValue(value, buildSafeTemplateContext(context as ActionContext))
  }

  return value
}

function buildOpenMercatoApiUrl(endpoint: string): string {
  if (!endpoint.startsWith('/api/')) {
    throw new Error(`CALL_OPEN_MERCATO only supports /api/* paths, got: ${endpoint}`)
  }
  const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')
  return `${appUrl}${endpoint}`
}

function interpolateJsonRequestBody(value: string, context: ActionContext): string | null {
  const parts: string[] = []
  let copiedUntil = 0
  let index = 0

  while (index < value.length) {
    const code = value.charCodeAt(index)

    if (code === 34) {
      let end = index + 1
      while (end < value.length) {
        const innerCode = value.charCodeAt(end)
        if (innerCode === 92) {
          end += 2
          continue
        }
        if (innerCode === 34) {
          break
        }
        end += 1
      }
      if (end >= value.length) {
        return null
      }
      const token = value.slice(index, end + 1)
      parts.push(
        value.slice(copiedUntil, index),
        JSON.stringify(interpolateMessage(JSON.parse(token) as string, context)),
      )
      index = end + 1
      copiedUntil = index
      continue
    }

    if (code === 123 && value.charCodeAt(index + 1) === 123) {
      const closing = value.indexOf('}', index + 2)
      if (closing === -1 || closing === index + 2 || value.charCodeAt(closing + 1) !== 125) {
        return null
      }
      const tokenEnd = closing + 2
      const token = value.slice(index, tokenEnd)
      const path = value.slice(index + 2, closing)
      const resolved: unknown = resolveValue(`{{${path.trim()}}}`, context)
      parts.push(
        value.slice(copiedUntil, index),
        JSON.stringify(resolved) ?? token,
      )
      index = tokenEnd
      copiedUntil = index
      continue
    }

    index += 1
  }

  if (copiedUntil === 0) return value
  parts.push(value.slice(copiedUntil))
  return parts.join('')
}

function normalizeOpenMercatoRequestBody(value: unknown, context: ActionContext): unknown {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') return interpolateActionValue(value, context)

  try {
    const json = interpolateJsonRequestBody(value, context)
    if (json !== null) {
      return JSON.parse(json)
    }
  } catch {
    // Fall through to plain-string interpolation when the body is not valid JSON.
  }

  const interpolated = interpolateMessage(value, context)
  return interpolated.trim() ? interpolated : undefined
}

function interpolateActionValue(value: any, context: ActionContext): any {
  if (typeof value === 'string') {
    return interpolateMessage(value, context)
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateActionValue(item, context))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, interpolateActionValue(entry, context)]),
    )
  }
  return value
}

async function parseOpenMercatoResponseBody(response: Response): Promise<any> {
  const contentType = response.headers.get('content-type')
  try {
    if (contentType && contentType.includes('application/json')) {
      return await response.json()
    }
    return await response.text()
  } catch {
    return null
  }
}

function throwOpenMercatoResponseError(status: number): never {
  const error: Error & { retriable?: boolean } = new Error(`CALL_OPEN_MERCATO request failed with status ${status}`)
  if (status >= 500) {
    error.retriable = true
  }
  throw error
}
