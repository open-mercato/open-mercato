import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isDeepStrictEqual } from 'node:util'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { NextResponse } from 'next/server'
import { resolveFeatureAccess } from '../../../lib/time-tracking/featureAccess'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { CrudHttpError, forbidden, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { assertOptimisticLock, readOptimisticLockExpected } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitStaffEvent } from '../../../events'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { buildTimeTrackingSettingsSchema, getTimeTrackingSettingKey, type TimeTrackingSettingKeyDefinition } from '../../../lib/time-tracking/settingKeys'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { STAFF_TIME_TRACKING_RESOURCE_KINDS } from '../../guards'
import {
  readSearchParamsRecord,
  runTimesheetInterceptors,
} from '../_shared/withTimesheetInterceptors'
import {
  preserveOmittedSupportSettings,
  listTimeTrackingSettingKeys,
  readTimeTrackingSettingValue,
  readTimeTrackingSettings,
  STAFF_TIME_TRACKING_MODULE_ID,
  writeTimeTrackingSettings,
  type TimeTrackingSettings,
} from '../../../lib/time-tracking/settings'

const logger = createLogger('staff').child({ component: 'api/timesheets/settings' })

const VIEW_FEATURE = 'staff.timesheets.view'
const MANAGE_FEATURE = 'staff.timesheets.settings.manage'
const RESOURCE_KIND = STAFF_TIME_TRACKING_RESOURCE_KINDS.settings
const RESOURCE_ID = 'time_tracking'
const EXPECTED_TENANT_PARAM = 'expectedTenantId'
const CHANGED_KEYS_PARAM = 'changedKeys'
const changedKeysSchema = z.array(z.string().min(1)).min(1).describe('Registry keys to update, one changedKeys query parameter per key. Omit for a legacy full settings update.')
const TENANT_SCOPE_CHANGED_CODE = 'tenant_scope_changed'
const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

export const metadata = {
  GET: { requireAuth: true, requireFeatures: [VIEW_FEATURE] },
  PUT: { requireAuth: true, requireFeatures: [MANAGE_FEATURE] },
}

/**
 * EP-42 — derived from the setting-key registry, so a contributed key is published in
 * the OpenAPI response shape instead of being invisible to it. Rebuilt per read for the
 * same reason the request schema is: a key may be registered after this module loads.
 */
function settingsResponseSchema(): z.ZodTypeAny {
  return buildTimeTrackingSettingsSchema()
}

type SettingsContext = {
  container: Awaited<ReturnType<typeof createRequestContainer>>
  tenantId: string
  organizationId: string | null
  actorId: string
  translate: (key: string, fallback?: string) => string
}

async function resolveSettingsContext(req: Request): Promise<SettingsContext> {
  const container = await createRequestContainer()
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  if (!auth || !auth.tenantId) {
    throw new CrudHttpError(401, { error: translate('staff.errors.unauthorized', 'Unauthorized') })
  }
  const actorId =
    (typeof auth.sub === 'string' && auth.sub.trim().length > 0 && auth.sub) ||
    (typeof auth.userId === 'string' && auth.userId.trim().length > 0 && auth.userId) ||
    (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0 && auth.keyId) ||
    'system'
  const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== auth.tenantId
    || (Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 0)
  ) {
    throw forbidden(translate('staff.errors.forbidden', 'Forbidden'))
  }
  if (organizationScope.selectionRejected === true) {
    if (isSelectionRejectedByFeatureScope(organizationScope)) {
      throw forbidden(translate('staff.errors.forbidden', 'Forbidden'))
    }
    const headers = req.method === 'GET' ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE } : undefined
    throw new CrudHttpError(
      422,
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      headers ? { headers } : undefined,
    )
  }
  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    throw forbidden(translate('staff.errors.forbidden', 'Forbidden'))
  }
  const organizationId = organizationScope.selectedId
    ?? (Array.isArray(organizationScope.filterIds) && organizationScope.filterIds.length === 1
      ? organizationScope.filterIds[0]
      : Array.isArray(organizationScope.allowedIds) && organizationScope.allowedIds.length === 1
        ? organizationScope.allowedIds[0]
        : null)
  if (
    organizationId !== null
    && (
      (Array.isArray(organizationScope.allowedIds) && !organizationScope.allowedIds.includes(organizationId))
      || (Array.isArray(organizationScope.filterIds) && !organizationScope.filterIds.includes(organizationId))
    )
  ) {
    throw forbidden(translate('staff.errors.forbidden', 'Forbidden'))
  }
  return {
    container,
    tenantId: organizationScope.tenantId,
    organizationId,
    actorId,
    translate,
  }
}

function resolveConfigService(context: SettingsContext): ModuleConfigService {
  return context.container.resolve('moduleConfigService') as ModuleConfigService
}

async function GET(req: Request) {
  try {
    const context = await resolveSettingsContext(req)
    const access = await resolveFeatureAccess(context.container, context.actorId || null, [VIEW_FEATURE], {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    })
    if (!access.allowed) {
      throw forbidden(context.translate('staff.errors.forbidden', 'Forbidden'))
    }
    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'GET',
      scope: {
        container: context.container,
        userId: context.actorId,
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        userFeatures: access.grantedFeatures,
        tenantGlobal: true,
      },
      query: readSearchParamsRecord(req.url),
    })
    if (!interceptors.ok) return interceptors.response

    let version: string | null = null
    const settings = await readTimeTrackingSettings(resolveConfigService(context), {
      tenantId: context.tenantId,
    }, (value) => { version = value })
    const response = await interceptors.session.respond(200, settings)
    response.headers.set(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME, version ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
    return response
  } catch (err) {
    return errorResponse(err, 'staff.timesheets.settings.GET failed')
  }
}

function assertExpectedTenant(req: Request, context: SettingsContext): void {
  const expectedTenantId = new URL(req.url).searchParams.get(EXPECTED_TENANT_PARAM)
  if (!expectedTenantId || expectedTenantId === context.tenantId) return
  throw new CrudHttpError(409, {
    error: context.translate(
      'staff.errors.tenantScopeChanged',
      'The selected tenant changed before the request was processed.',
    ),
    code: TENANT_SCOPE_CHANGED_CODE,
  })
}

function readChangedKeys(
  req: Request,
  body: Record<string, unknown>,
  translate: (key: string, fallback?: string) => string,
): TimeTrackingSettingKeyDefinition[] | null {
  const searchParams = new URL(req.url).searchParams
  if (!searchParams.has(CHANGED_KEYS_PARAM)) return null

  return z.array(z.string().transform((key, validation) => {
    const entry = getTimeTrackingSettingKey(key)
    const group = entry ? body[entry.group] : undefined
    if (!entry || !group || typeof group !== 'object' || !Object.hasOwn(group, entry.key)) {
      validation.addIssue({
        code: 'custom',
        message: translate(
          'staff.errors.invalidChangedKey',
          'Changed keys must be registered and present in the settings body',
        ),
      })
      return z.NEVER
    }
    return entry
  })).parse([...new Set(changedKeysSchema.parse(searchParams.getAll(CHANGED_KEYS_PARAM)))])
}

/**
 * A `before` interceptor on this route may add a related setting to the body
 * under a key the client never listed in `changedKeys` (EP-12). The masked
 * write below only persists `changedKeys`, so without this an interceptor's
 * edit to an unselected key would validate, respond 200, and then vanish —
 * silently discarded instead of written. Comparing the pre- and
 * post-interceptor body over every registered key, not just `changedKeys`,
 * finds exactly the keys an interceptor touched so they can be folded into
 * the write set alongside the client's own selection.
 */
function detectInterceptorModifiedKeys(
  rawBody: Record<string, unknown>,
  interceptedBody: Record<string, unknown>,
): TimeTrackingSettingKeyDefinition[] {
  const modified: TimeTrackingSettingKeyDefinition[] = []
  for (const entry of listTimeTrackingSettingKeys()) {
    const beforeGroup = rawBody[entry.group]
    const afterGroup = interceptedBody[entry.group]
    const afterHasKey = !!afterGroup && typeof afterGroup === 'object' && Object.hasOwn(afterGroup, entry.key)
    if (!afterHasKey) continue
    const beforeHasKey = !!beforeGroup && typeof beforeGroup === 'object' && Object.hasOwn(beforeGroup, entry.key)
    const afterValue = (afterGroup as Record<string, unknown>)[entry.key]
    const beforeValue = beforeHasKey ? (beforeGroup as Record<string, unknown>)[entry.key] : undefined
    if (!beforeHasKey || !isDeepStrictEqual(beforeValue, afterValue)) {
      modified.push(entry)
    }
  }
  return modified
}

function mergeSettingKeys(
  base: TimeTrackingSettingKeyDefinition[],
  extra: TimeTrackingSettingKeyDefinition[],
): TimeTrackingSettingKeyDefinition[] {
  const merged = [...base]
  const seen = new Set(base.map(({ id }) => id))
  for (const entry of extra) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    merged.push(entry)
  }
  return merged
}

async function PUT(req: Request) {
  try {
    const context = await resolveSettingsContext(req)
    assertExpectedTenant(req, context)
    // One lookup through the module's single RBAC authority, answering both
    // questions this route asks: may the caller manage settings, and what grant
    // list do the interceptors and the mutation-guard registry gate on. The
    // decision is checked unconditionally and fails closed; the list is plumbing
    // and is empty — never absent — when RBAC could not produce it.
    const access = await resolveFeatureAccess(context.container, context.actorId || null, [MANAGE_FEATURE], {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
    })
    if (!access.allowed) {
      throw forbidden(context.translate('staff.errors.forbidden', 'Forbidden'))
    }
    await requireTenantWideWriteAccess({
      container: context.container,
      userId: context.actorId,
      tenantId: context.tenantId,
      features: [MANAGE_FEATURE],
    })
    const grantedFeatures = access.grantedFeatures

    const rawBody = await readJsonSafe<Record<string, unknown>>(req, {})
    const interceptors = await runTimesheetInterceptors({
      request: req,
      method: 'PUT',
      scope: {
        container: context.container,
        userId: context.actorId,
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        userFeatures: grantedFeatures,
        tenantGlobal: true,
      },
      body: rawBody,
    })
    if (!interceptors.ok) return interceptors.response
    const { session } = interceptors

    const settingsSchema = buildTimeTrackingSettingsSchema()
    const configService = resolveConfigService(context)
    const configScope = { tenantId: context.tenantId }
    const changedKeys = readChangedKeys(req, session.body, context.translate)
    const requestBody = changedKeys
      ? session.body
      : await preserveOmittedSupportSettings(configService, configScope, session.body)
    let parsed = settingsSchema.parse(requestBody) as TimeTrackingSettings
    let effectiveChangedKeys = changedKeys
    if (changedKeys) {
      effectiveChangedKeys = mergeSettingKeys(changedKeys, detectInterceptorModifiedKeys(rawBody ?? {}, session.body))
      const current = await readTimeTrackingSettings(configService, configScope)
      for (const { id, group, key } of effectiveChangedKeys) {
        current[group] = { ...current[group], [key]: readTimeTrackingSettingValue(parsed, id) }
      }
      parsed = current
    }

    const guardResult = await runRouteMutationGuards({
      container: context.container,
      req,
      auth: {
        userId: context.actorId,
        tenantId: context.tenantId,
        organizationId: context.organizationId,
        userFeatures: grantedFeatures,
      },
      input: {
        resourceKind: RESOURCE_KIND,
        resourceId: RESOURCE_ID,
        operation: 'update',
        mutationPayload: parsed,
      },
    })
    if (!guardResult.ok) return guardResult.response

    const guardPayload = guardResult.modifiedPayload
    let effective = parsed
    if (guardPayload) {
      const merged = { ...parsed, ...guardPayload }
      if (effectiveChangedKeys) {
        for (const [group, value] of Object.entries(guardPayload)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            merged[group] = { ...parsed[group], ...value }
          }
        }
      }
      effective = settingsSchema.parse(merged) as TimeTrackingSettings
    }

    let settings: TimeTrackingSettings
    let version: string | null = null
    if (effectiveChangedKeys || configService.updateTenantRecordsAtomic) {
      const keys = listTimeTrackingSettingKeys()
      const writeKeys = new Set((effectiveChangedKeys ?? keys).map(({ id }) => id))
      if (guardPayload) {
        for (const { id } of listTimeTrackingSettingKeys()) {
          if (!isDeepStrictEqual(readTimeTrackingSettingValue(parsed, id), readTimeTrackingSettingValue(effective, id))) {
            writeKeys.add(id)
          }
        }
      }
      const updates = Object.fromEntries(Array.from(writeKeys, (id) => [id, readTimeTrackingSettingValue(effective, id)]))
      if (configService.updateTenantRecordsAtomic) {
        const moduleId = STAFF_TIME_TRACKING_MODULE_ID
        const expected = readOptimisticLockExpected(req)
        await configService.updateTenantRecordsAtomic({
          tenantId: context.tenantId,
          lockKey: `staff.time_tracking.settings:${context.tenantId}`,
          keys: keys.map(({ id: name }) => ({ moduleId, name })),
          mutations: Object.entries(updates).map(([name, value]) => ({ moduleId, name, value })),
          beforeWrite: ({ maxUpdatedAt, records }) => {
            // The token is the version of the entire settings document. A newer
            // unrelated key is safe to retain when this write has an explicit mask.
            if (effectiveChangedKeys && expected && maxUpdatedAt && records.length > 0) {
              const baseline = Date.parse(expected)
              const untouched = records.every((record) =>
                !writeKeys.has(record.name) || Date.parse(record.updatedAt) <= baseline,
              )
              if (baseline < Date.parse(maxUpdatedAt) && untouched) return
            }
            assertOptimisticLock({
              resourceKind: RESOURCE_KIND, resourceId: RESOURCE_ID, expected,
              current: maxUpdatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
            })
          },
        })
      } else if (configService.setTenantValues) {
        await configService.setTenantValues(STAFF_TIME_TRACKING_MODULE_ID, updates, context.tenantId)
      } else {
        for (const [name, value] of Object.entries(updates)) {
          await configService.setValue(STAFF_TIME_TRACKING_MODULE_ID, name, value, configScope)
        }
      }
      settings = await readTimeTrackingSettings(configService, configScope, (value) => { version = value })
    } else {
      settings = await writeTimeTrackingSettings(configService, configScope, effective)
    }

    await guardResult.runAfterSuccess()

    void emitStaffEvent('staff.timesheets.time_tracking.settings_updated', {
      tenantId: context.tenantId,
      organizationId: context.organizationId,
      settings,
    }, { persistent: true, ...organizationEventScope(context) }).catch((err) => {
      logger.error('staff.timesheets emit time_tracking.settings_updated failed', { err })
      getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.emit_time_tracking_settings_updated_failed' })
    })

    const response = await session.respond(200, settings)
    if (version) response.headers.set(OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME, version)
    return response
  } catch (err) {
    return errorResponse(err, 'staff.timesheets.settings.PUT failed')
  }
}

async function errorResponse(err: unknown, message: string) {
  if (isCrudHttpError(err)) {
    return NextResponse.json(err.body, {
      status: err.status,
      ...(err.headers ? { headers: err.headers } : {}),
    })
  }
  const { translate } = await resolveTranslations()
  if (err instanceof z.ZodError) {
    return NextResponse.json(
      { error: translate('staff.errors.invalid_request', 'Invalid request'), details: err.issues },
      { status: 400 },
    )
  }
  logger.error(message, { err })
  getTelemetryRuntime()?.reportError(err, { module: 'staff', code: 'staff.settings_failed' })
  return NextResponse.json(
    { error: translate('staff.errors.internal', 'Internal server error') },
    { status: 500 },
  )
}

const getDoc: OpenApiMethodDoc = {
  summary: 'Read time tracking settings',
  tags: ['Staff'],
  get responses() {
    return [
      { status: 200, description: 'Tenant time tracking settings', schema: settingsResponseSchema() },
      { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
      { status: 403, description: 'Forbidden or empty organization scope', schema: z.object({ error: z.string() }) },
      {
        status: 422,
        description: 'Selected organization is no longer available',
        schema: z.object({ error: z.string(), code: z.literal('organization_selection_invalid') }),
      },
    ]
  },
}

const putDoc: OpenApiMethodDoc = {
  summary: 'Update time tracking settings',
  tags: ['Staff'],
  query: z.object({
    [EXPECTED_TENANT_PARAM]: z.string().uuid().optional(),
    [CHANGED_KEYS_PARAM]: changedKeysSchema.optional(),
  }),
  get requestBody() {
    return { schema: buildTimeTrackingSettingsSchema() }
  },
  get responses() {
    return [
      { status: 200, description: 'Updated time tracking settings', schema: settingsResponseSchema() },
    ]
  },
  errors: [
    { status: 400, description: 'Invalid request body' },
    { status: 401, description: 'Unauthorized' },
    { status: 403, description: 'Missing staff.timesheets.settings.manage or empty organization scope' },
    { status: 409, description: 'The resolved tenant differs from expectedTenantId' },
    { status: 422, description: 'Selected organization is no longer available (organization_selection_invalid)' },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Staff',
  summary: 'Time tracking module settings',
  methods: {
    GET: getDoc,
    PUT: putDoc,
  },
}

export { GET, PUT }
