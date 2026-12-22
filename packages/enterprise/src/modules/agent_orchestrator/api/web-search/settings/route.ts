import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ENCRYPTION_UNAVAILABLE_CODE,
  ENCRYPTION_UNAVAILABLE_ERROR_KEY,
  isEncryptionUnavailableError,
} from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { describeOptionsSchema, filterDescribedOptions, maskSecrets } from '@open-mercato/web-research'
import {
  WEB_SEARCH_CONFIG_MODULE,
  WEB_SEARCH_CONFIG_NAME,
  resolveWebSearchSettings,
  storedSettingsSchema,
  type WebSearchSettings,
} from '../../../lib/webSearch/policy'
import { canEncryptSecrets, describeSecretsWithoutKey } from '../../../lib/webSearch/secretStorage'
import { loadWebSearchRegistry } from '../../../lib/webSearch/settingsWrite'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import {
  UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
  WEB_SEARCH_WRITE_FEATURES,
  hasWebSearchWriteAccess,
  type UpdateWebSearchSettingsCommandInput,
  type UpdateWebSearchSettingsCommandResult,
} from '../../../commands/webSearch'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { buildWebSearchAdapter } from '../../../lib/webSearch/registry'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Read/write the tenant's web-search policy.
 *
 * GET also returns the installed adapter catalogue so the admin form can list
 * adapters that exist but are not yet in the policy — otherwise installing a new
 * adapter package would leave it invisible until someone hand-wrote its entry.
 */
/**
 * Reading the policy uses the same view-level gate as the rest of the module, so
 * the settings page is reachable wherever the other agent pages are; `canWrite`
 * tells the page whether to offer the form. Writing needs `agents.manage` in
 * every organization of the tenant — it configures outbound egress and stores
 * adapter credentials for the whole tenant — and goes through the undoable
 * `agent_orchestrator.webSearchSettings.update` command.
 */
const logger = createLogger('agent_orchestrator').child({ component: 'web-search-settings' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
  PUT: { requireAuth: true, requireFeatures: [...WEB_SEARCH_WRITE_FEATURES] },
}

type ModuleConfigServiceLike = {
  getRecord?(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null },
  ): Promise<{ value: unknown; source?: string; updatedAt?: string } | null>
  invalidate?(moduleId: string, name?: string, scope?: { tenantId?: string | null }): Promise<void>
}

/**
 * With a per-process cache another instance's save never reaches this one, so a
 * cached row can carry an old version (letting a stale save through) and old
 * values (which a partial save would write back).
 */
async function dropCachedSettings(service: ModuleConfigServiceLike, tenantId: string): Promise<void> {
  await service.invalidate?.(WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME, { tenantId })
}

/**
 * Optimistic-lock version of the tenant's own row, `null` while it has none.
 * An inherited instance row is not a version of the tenant's settings. Read
 * errors propagate, so a failed read can never pass for "nothing saved yet".
 */
async function readTenantVersion(service: ModuleConfigServiceLike, tenantId: string): Promise<string | null> {
  await dropCachedSettings(service, tenantId)
  const record = await service.getRecord?.(WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME, { tenantId })
  return record?.source === 'tenant' ? (record.updatedAt ?? null) : null
}

/**
 * A failed read answers `null`, which the page turns into the not-yet-saved
 * version: a later save conflicts if a row does exist, so nothing is overwritten.
 */
async function readVersionForResponse(container: AwilixContainer, tenantId: string | null): Promise<string | null> {
  if (!tenantId) return null
  try {
    const service = container.resolve('moduleConfigService') as ModuleConfigServiceLike
    return await readTenantVersion(service, tenantId)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'agent_orchestrator',
      code: 'agent_orchestrator.web_search_settings_version_read_failed',
    })
    logger.warn('Could not read the web-search settings version', { tenantId, err })
    return null
  }
}

/**
 * Describes every installed adapter: its configurable fields (derived from the
 * adapter's own schema, so a third-party package needs no UI of its own) and
 * whether the stored options actually satisfy it. `configured: false` is what an
 * operator sees after installing an adapter that still needs a key — the same
 * check the engine uses at request time, so the two can never disagree.
 */
function catalogue(container: AwilixContainer, settings: WebSearchSettings) {
  const registry = loadWebSearchRegistry(container)
  return {
    installed: registry.loaded.map((entry) => {
      const fields = describeOptionsSchema(entry.module)
      const rawStored = Object.hasOwn(settings.adapterOptions, entry.module.id)
        ? settings.adapterOptions[entry.module.id]
        : undefined
      const stored =
        typeof rawStored === 'object' && rawStored !== null && !Array.isArray(rawStored)
          ? filterDescribedOptions(rawStored as Record<string, unknown>, fields)
          : {}
      const built = buildWebSearchAdapter(entry, settings, container)
      const readiness = built.adapter.readiness()
      return {
        id: entry.module.id,
        kind: entry.module.kind,
        packageName: entry.packageName,
        fields,
        options: maskSecrets(stored, fields),
        configured: readiness.ready,
        configurationHint: readiness.ready ? null : readiness.reason,
      }
    }),
    rejected: registry.rejected.map((entry) => ({ ...entry })),
  }
}

export async function GET(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const container = await createRequestContainer()
  // Read before the settings, so a save landing in between yields a conflict
  // rather than a fresh version paired with stale values.
  const updatedAt = await readVersionForResponse(container, auth.tenantId ?? null)
  const settings = await resolveWebSearchSettings(container, auth.tenantId ?? null)
  const { installed, rejected } = catalogue(container, settings)

  return NextResponse.json({
    policy: settings.policy,
    guardrails: settings.guardrails,
    source: settings.source,
    installed,
    rejected,
    // Answered before the operator pastes a key, not after it is on disk.
    secretsEncrypted: await canEncryptSecrets(container, auth.tenantId ?? null),
    secretsWithoutKey: describeSecretsWithoutKey(),
    updatedAt,
    canWrite: await hasWebSearchWriteAccess(container, auth, auth.tenantId ?? null),
  })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'A tenant scope is required to save web-search settings' }, { status: 400 })
  }

  const container = await createRequestContainer()
  if (!(await hasWebSearchWriteAccess(container, auth, auth.tenantId))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = storedSettingsSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid settings', details: parsed.error.issues }, { status: 400 })
  }

  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  const commandBus = container.resolve('commandBus') as CommandBus
  const commandCtx: CommandRuntimeContext = {
    container,
    auth: { ...auth, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: organizationId ? [organizationId] : null,
    request: req,
  }

  let saved: UpdateWebSearchSettingsCommandResult
  try {
    const { result } = await commandBus.execute<UpdateWebSearchSettingsCommandInput, UpdateWebSearchSettingsCommandResult>(
      UPDATE_WEB_SEARCH_SETTINGS_COMMAND_ID,
      { input: { tenantId: auth.tenantId, patch: parsed.data }, ctx: commandCtx },
    )
    saved = result
  } catch (err) {
    if (isEncryptionUnavailableError(err)) {
      logger.warn('Web-search settings were not saved because the tenant encryption key is unavailable', {
        tenantId: auth.tenantId,
        err,
      })
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(ENCRYPTION_UNAVAILABLE_ERROR_KEY, 'Service temporarily unavailable. Please try again in a moment.'),
          code: ENCRYPTION_UNAVAILABLE_CODE,
        },
        { status: err.status, headers: err.headers },
      )
    }
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }

  const settings = await resolveWebSearchSettings(container, auth.tenantId)
  const { installed } = catalogue(container, settings)
  return NextResponse.json({
    policy: settings.policy,
    guardrails: settings.guardrails,
    source: settings.source,
    installed,
    secretsEncrypted: saved.encrypted && (await canEncryptSecrets(container, auth.tenantId ?? null)),
    secretsWithoutKey: describeSecretsWithoutKey(),
    updatedAt: saved.updatedAt,
    canWrite: true,
  })
}

const settingsResponseSchema = z.object({
  policy: z.object({}).passthrough(),
  guardrails: z.object({}).passthrough(),
  source: z.enum(['tenant', 'instance']),
  installed: z
    .array(
      z.object({
        id: z.string(),
        kind: z.string(),
        packageName: z.string(),
        fields: z.array(z.object({
          name: z.string(),
          kind: z.string(),
          required: z.boolean(),
          secret: z.boolean(),
          default: z.union([z.boolean(), z.string()]).optional(),
        })),
        options: z.record(z.string(), z.unknown()),
        configured: z.boolean(),
        configurationHint: z.string().nullable(),
      }),
    )
    .optional(),
  rejected: z
    .array(z.object({ id: z.string().nullable(), packageName: z.string(), reason: z.string() }))
    .optional(),
  secretsEncrypted: z.boolean().optional(),
  secretsWithoutKey: z.enum(['plaintext', 'refused']).optional(),
  updatedAt: z.string().nullable().optional(),
  canWrite: z.boolean().optional(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent web-search settings',
  methods: {
    GET: {
      summary: 'Read the resolved web-search policy and installed adapter catalogue',
      description:
        'Returns the tenant-resolved policy (env default overlaid with the tenant row), the guardrails, every installed adapter package, and canWrite — whether the caller holds agent_orchestrator.agents.manage in every organization of the tenant. Gated by agent_orchestrator.agents.view.',
      responses: [{ status: 200, description: 'Resolved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Missing agent_orchestrator.agents.view', schema: z.object({ error: z.string() }) },
      ],
    },
    PUT: {
      summary: 'Save the tenant web-search policy',
      description:
        'Writes the tenant-scoped policy row through the undoable agent_orchestrator.webSearchSettings.update command (audit snapshots and undo data carry no adapter credential; undo of a save that replaced a credential is refused with 409). Requires agent_orchestrator.agents.manage in every organization of the tenant (or super admin). Validated against the engine policy schema; unknown adapters in `adapters` are accepted so a policy can be written before its package is installed, whereas `adapterOptions` only accepts installed adapters and option keys returned in `installed[].fields`. Send the loaded `updatedAt` in the x-om-ext-optimistic-lock-expected-updated-at header to reject a stale save; while `updatedAt` is null, send 1970-01-01T00:00:00.000Z.',
      responses: [{ status: 200, description: 'Saved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid settings, missing tenant, unsupported adapter option key, unknown adapter in adapterOptions, or masked credentials echoed while changing an adapter URL', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Missing agent_orchestrator.agents.manage in some organization of the tenant', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'The settings changed since the version sent in the optimistic-lock header', schema: z.object({ error: z.string(), code: z.literal('optimistic_lock_conflict'), currentUpdatedAt: z.string(), expectedUpdatedAt: z.string() }) },
        { status: 503, description: 'Config store unavailable, the web-search adapter registry is unavailable or incomplete, the tenant encryption key is unavailable for a secret value (code ENCRYPTION_UNAVAILABLE), or a retained credential is sealed under a key that is no longer readable', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}
