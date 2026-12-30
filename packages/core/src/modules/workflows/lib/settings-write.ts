import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/core/modules/directory/constants'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { AwilixContainer } from 'awilix'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { NextResponse } from 'next/server'
import { reportErrorSafely } from './report-error-safely'

type SettingsVersion = { updatedAt?: string }

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export type ValidatedWorkflowSettingsScope = {
  tenantId: string
  organizationId: string | null
  organizationScope: OrganizationScope
}

/**
 * Validated scope input for `writeWorkflowSettings`. Callers that omit
 * `organizationScope` must supply an already-authorized `organizationId`.
 */
export type WorkflowSettingsWriteScope = {
  sub: string
  tenantId: string
  organizationId: string | null
  organizationScope?: OrganizationScope | null
}

/**
 * Legacy input shape preserved for backward compatibility. Callers that omit
 * `organizationId` and `organizationScope` are bridged through
 * `resolveWorkflowSettingsScope` against the incoming request.
 */
export type LegacyWorkflowSettingsWriteAuth = {
  sub: string
  tenantId: string
  orgId?: string | null
}

export type WorkflowSettingsWriteAuth = WorkflowSettingsWriteScope | LegacyWorkflowSettingsWriteAuth

function hasExplicitOrganizationId(
  auth: WorkflowSettingsWriteAuth,
): auth is WorkflowSettingsWriteScope {
  return 'organizationId' in auth && auth.organizationId !== undefined
}

function hasExplicitOrganizationScope(
  auth: WorkflowSettingsWriteAuth,
): auth is WorkflowSettingsWriteAuth & { organizationScope: OrganizationScope } {
  return 'organizationScope' in auth && auth.organizationScope != null
}

function normalizeScopeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function deriveScopeOrganizationId(scope: OrganizationScope): string | null {
  const selectedId = normalizeScopeOrganizationId(scope.selectedId)
  if (selectedId) return selectedId
  if (Array.isArray(scope.filterIds) && scope.filterIds.length === 1) {
    return normalizeScopeOrganizationId(scope.filterIds[0])
  }
  if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) {
    return normalizeScopeOrganizationId(scope.allowedIds[0])
  }
  return null
}

async function forbiddenSettingsResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('api.errors.forbidden', 'Forbidden') },
    { status: 403 },
  )
}

export async function validateWorkflowSettingsScope(
  request: Request,
  authTenantId: string,
  organizationScope: OrganizationScope,
): Promise<ValidatedWorkflowSettingsScope | { response: NextResponse }> {
  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== authTenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    return { response: await forbiddenSettingsResponse() }
  }

  if (organizationScope.selectionRejected === true) {
    if (isSelectionRejectedByFeatureScope(organizationScope)) {
      return { response: await forbiddenSettingsResponse() }
    }
    const { translate } = await resolveTranslations()
    const headers = request.method.toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    return {
      response: NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return { response: await forbiddenSettingsResponse() }
  }

  const organizationId = deriveScopeOrganizationId(organizationScope)
  if (
    organizationId !== null
    && (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId))
    )
  ) {
    return { response: await forbiddenSettingsResponse() }
  }

  return {
    tenantId: organizationScope.tenantId,
    organizationId,
    organizationScope,
  }
}

export async function resolveWorkflowSettingsScope(
  container: AwilixContainer,
  auth: NonNullable<AuthContext>,
  authTenantId: string,
  request: Request,
): Promise<ValidatedWorkflowSettingsScope | { response: NextResponse }> {
  let organizationScope: OrganizationScope
  try {
    organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request })
  } catch (error) {
    reportSettingsUnavailable(error)
    return { response: await settingsUnavailable() }
  }
  return validateWorkflowSettingsScope(request, authTenantId, organizationScope)
}

export function reportSettingsUnavailable(error: unknown): null {
  reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_service_unavailable' })
  return null
}

export async function settingsUnavailable() {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('workflows.settings.unavailable', 'Workflow settings are unavailable. Try again later.') },
    { status: 503 },
  )
}

async function inheritedValue(service: ModuleConfigService, key: string): Promise<unknown> {
  if (service.getScopedRecordFresh) return (await service.getScopedRecordFresh('workflows', key))?.value
  return service.getValue('workflows', key)
}

/** A tenant override owns its version. An inherited value still means the
 * first write will create a new tenant row, regardless of the global version. */
async function settingsSnapshot(
  service: ModuleConfigService,
  tenantId: string,
  key: string,
): Promise<{ value: unknown } & SettingsVersion> {
  if (service.getScopedRecordFresh) {
    const row = await service.getScopedRecordFresh('workflows', key, { tenantId })
    if (row) return { value: row.value, updatedAt: row.updatedAt }
    return { value: await inheritedValue(service, key), updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
  }
  if (typeof service.getRecord === 'function') {
    // The original service returns either a tenant record or the instance default.
    const row = await service.getRecord('workflows', key, { tenantId })
    if (row?.source === 'tenant' && row.tenantId === tenantId) {
      return { value: row.value, updatedAt: row.updatedAt }
    }
    if (row && (row.source !== 'instance' || row.tenantId !== null)) {
      throw new Error('[internal] Unexpected workflow settings record scope')
    }
    return { value: row?.value, updatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
  }
  // Minimal overrides can read only the value. They cannot compare a version
  // on the next save, even if setValue happens to return a dated record.
  return { value: await service.getValue('workflows', key, { scope: { tenantId } }) }
}

export async function readWorkflowSettings(
  container: AwilixContainer | null,
  tenantId: string,
  key: string,
): Promise<{ value: unknown } & SettingsVersion> {
  try {
    const service = container?.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return { value: undefined }
    return await settingsSnapshot(service, tenantId, key)
  } catch (error) {
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_read_failed' })
    return { value: undefined }
  }
}

export async function canWriteWorkflowSettings(
  container: AwilixContainer | null,
  userId: string,
  tenantId: string,
  features: readonly string[],
): Promise<boolean> {
  if (!container) return false
  try {
    await requireTenantWideWriteAccess({ container, userId, tenantId, features })
    return true
  } catch (error) {
    if (!isCrudHttpError(error) || error.status !== 403) {
      reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_access_failed' })
    }
    return false
  }
}

export async function writeWorkflowSettings(
  container: AwilixContainer | null,
  request: Request,
  auth: WorkflowSettingsWriteAuth,
  features: readonly string[],
  key: string,
  payload: Record<string, unknown>,
  resolveValue: (payload: Record<string, unknown>, current: unknown) => unknown,
  respond: (value: unknown, version: SettingsVersion) => Record<string, unknown>,
) {
  const authTenantId = typeof auth.tenantId === 'string' ? auth.tenantId.trim() : ''
  const resourceKind = 'workflows.' + key
  try {
    if (!container) return settingsUnavailable()
    if (!authTenantId) return forbiddenSettingsResponse()

    let tenantId: string
    let organizationId: string | null
    let organizationScope: OrganizationScope | null | undefined

    if (hasExplicitOrganizationScope(auth)) {
      const validated = await validateWorkflowSettingsScope(request, authTenantId, auth.organizationScope)
      if ('response' in validated) return validated.response
      tenantId = validated.tenantId
      organizationId = validated.organizationId
      organizationScope = validated.organizationScope
    } else if (hasExplicitOrganizationId(auth)) {
      tenantId = authTenantId
      organizationId = normalizeScopeOrganizationId(auth.organizationId)
      organizationScope = 'organizationScope' in auth ? auth.organizationScope : undefined
    } else {
      const legacyOrgId = 'orgId' in auth ? normalizeScopeOrganizationId(auth.orgId) : null
      const legacyAuth: NonNullable<AuthContext> = {
        ...(auth as Record<string, unknown>),
        sub: auth.sub,
        tenantId: authTenantId,
        orgId: legacyOrgId,
      }
      const validated = await resolveWorkflowSettingsScope(container, legacyAuth, authTenantId, request)
      if ('response' in validated) return validated.response
      tenantId = validated.tenantId
      organizationId = validated.organizationId
      organizationScope = validated.organizationScope
    }

    await requireTenantWideWriteAccess({ container, userId: auth.sub, tenantId, features })
    const service = container.resolve<ModuleConfigService>('moduleConfigService')
    if (!service) return settingsUnavailable()
    const guard = await runRouteMutationGuards({
      container,
      req: request,
      auth: {
        tenantId,
        userId: auth.sub,
        organizationId,
        ...(organizationScope !== undefined ? { organizationScope } : {}),
      },
      input: { resourceKind, resourceId: tenantId, operation: 'update', mutationPayload: payload },
    })
    if (!guard.ok) return guard.response
    const input = { ...payload, ...guard.modifiedPayload }
    const validate = (current: string | null | undefined) => enforceCommandOptimisticLockWithGuards(container, {
      resourceKind, resourceId: tenantId, current, request,
    })
    let result: unknown
    let version: SettingsVersion = {}
    if (service.mutateScopedRecord) {
      const updated = await service.mutateScopedRecord('workflows', key, { tenantId }, async current => {
        await validate(current?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
        result = resolveValue(input, current ? current.value : await inheritedValue(service, key))
        return { action: 'write' as const, value: result }
      })
      version = { updatedAt: updated.after?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }
    } else {
      const current = await settingsSnapshot(service, tenantId, key)
      await validate(current.updatedAt)
      result = resolveValue(input, current.value)
      const written = await service.setValue('workflows', key, result, { tenantId })
      if (current.updatedAt && written?.updatedAt) version = { updatedAt: written.updatedAt }
    }
    await guard.runAfterSuccess()
    return NextResponse.json(respond(result, version))
  } catch (error) {
    if (isCrudHttpError(error) && error.status !== 503) {
      return NextResponse.json(error.body, {
        status: error.status,
        ...(error.headers ? { headers: error.headers } : {}),
      })
    }
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.settings_write_failed' })
    return settingsUnavailable()
  }
}
