import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  ENCRYPTION_UNAVAILABLE_CODE,
  ENCRYPTION_UNAVAILABLE_ERROR_KEY,
  isEncryptionUnavailableError,
} from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import {
  describeOptionsSchema,
  maskSecrets,
  resolveAdapterModules,
  SECRET_PLACEHOLDER,
  unmaskSecrets,
  searchPolicySchema,
  type AdapterRegistryEntry,
} from '@open-mercato/web-research'
import {
  WEB_SEARCH_CONFIG_MODULE,
  WEB_SEARCH_CONFIG_NAME,
  resolveWebSearchSettings,
  storedSettingsSchema,
  type WebSearchSettings,
} from '../../../lib/webSearch/policy'
import { invalidateWebSearchHealthCache } from '../../../lib/webSearch/healthCache'
import { adapterSecretFields, canEncryptSecrets, describeSecretsWithoutKey, encryptAdapterSecrets } from '../../../lib/webSearch/secretStorage'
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
 * the settings page is reachable wherever the other agent pages are. Writing it
 * stays on `agents.manage` — this configures outbound egress and stores adapter
 * credentials.
 */
const logger = createLogger('agent_orchestrator').child({ component: 'web-search-settings' })

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
  PUT: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.manage'] },
}

type ModuleConfigServiceLike = {
  setValue(
    moduleId: string,
    name: string,
    value: unknown,
    scope?: { tenantId?: string | null },
  ): Promise<unknown>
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
 * The tenant's own stored row, not the env-overlaid view.
 *
 * A partial update must preserve what the tenant actually saved; merging over the
 * resolved settings would silently promote every deployment default into the
 * tenant row the first time anyone touched one field.
 */
async function readStoredValue(
  service: ModuleConfigServiceLike,
  tenantId: string,
): Promise<Record<string, unknown> | null> {
  if (!service.getRecord) return null
  try {
    const record = await service.getRecord(WEB_SEARCH_CONFIG_MODULE, WEB_SEARCH_CONFIG_NAME, { tenantId })
    const value = record?.value
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function loadRegistry(container: AwilixContainer) {
  try {
    return resolveAdapterModules((container.resolve('webResearchAdapterEntries') as AdapterRegistryEntry[]) ?? [])
  } catch {
    return resolveAdapterModules([])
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
  const registry = loadRegistry(container)
  return {
    installed: registry.loaded.map((entry) => {
      const fields = describeOptionsSchema(entry.module)
      const stored = (settings.adapterOptions[entry.module.id] as Record<string, unknown> | undefined) ?? {}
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

/**
 * Drops the guardrails a tenant row must never hold. Today that is
 * `allowPrivateHosts` — see `guardrailsSchema` in `lib/webSearch/policy.ts` for
 * why it is an instance decision.
 */
function stripInstanceOnlyGuardrails(guardrails: Record<string, unknown>): Record<string, unknown> {
  const { allowPrivateHosts: _instanceOnly, ...writable } = guardrails
  return writable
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
  })
}

export async function PUT(req: Request) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) {
    return NextResponse.json({ error: 'A tenant scope is required to save web-search settings' }, { status: 400 })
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

  const container = await createRequestContainer()
  let service: ModuleConfigServiceLike
  try {
    service = container.resolve('moduleConfigService') as ModuleConfigServiceLike
  } catch {
    return NextResponse.json({ error: 'Module configuration store is unavailable' }, { status: 503 })
  }

  const lockTarget = {
    resourceKind: 'agent_orchestrator.web_search_settings',
    resourceId: auth.tenantId,
    request: req,
  }
  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      ...lockTarget,
      current: await readTenantVersion(service, auth.tenantId),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  // Secrets are never sent to the browser, so the client echoes a placeholder
  // back for any it did not change. Restore those from what is already stored,
  // or a save from the settings form would wipe every key it was not shown.
  const current = await resolveWebSearchSettings(container, auth.tenantId)
  const registry = loadRegistry(container)
  const incomingOptions = (parsed.data.adapterOptions ?? {}) as Record<string, Record<string, unknown>>
  // Merged per adapter, not replaced, so saving one adapter's card cannot drop
  // the credentials of every other adapter the form did not submit.
  const adapterOptions: Record<string, unknown> = { ...current.adapterOptions, ...incomingOptions }
  for (const entry of registry.loaded) {
    const incoming = incomingOptions[entry.module.id]
    if (!incoming) continue
    const stored = (current.adapterOptions[entry.module.id] as Record<string, unknown> | undefined) ?? {}
    const fields = describeOptionsSchema(entry.module)
    const urlChanged = fields.some(
      (field) => (field.format === 'url' || /url$/i.test(field.name)) && incoming[field.name] !== stored[field.name],
    )
    if (urlChanged && fields.some((field) => field.secret && incoming[field.name] === SECRET_PLACEHOLDER)) {
      const { translate } = await resolveTranslations()
      return NextResponse.json(
        {
          error: translate(
            'agent_orchestrator.webSearch.errors.reenterCredentials',
            'Re-enter credentials when changing an adapter URL.',
          ),
        },
        { status: 400 },
      )
    }
    adapterOptions[entry.module.id] = unmaskSecrets(incoming, stored, fields)
  }

  /**
   * A partial update: every key the body omits keeps its stored value.
   *
   * The write replaces the whole stored document, so without this a body that
   * left out `guardrails` erased them — and the form used to autosave without
   * sending them, which dropped an operator's deny list the first time anyone
   * opened the screen. It is also what lets each section of the form own its own
   * Save button: a section submits its own fields and nothing else moves.
   */
  const { guardrails: incomingGuardrails, adapterOptions: _ignored, ...incomingPolicy } = parsed.data
  const storedPolicy = searchPolicySchema.safeParse(
    (await readStoredValue(service, auth.tenantId)) ?? {},
  )

  // Encrypted at the last moment, so everything above works in plaintext and
  // only the row is ciphertext. `encrypted: false` means no DEK was available —
  // it is reported to the operator rather than swallowed, because an API key
  // they believe is protected and is not is worse than one they know is bare.
  let sealed: Awaited<ReturnType<typeof encryptAdapterSecrets>>
  try {
    sealed = await encryptAdapterSecrets(
      container,
      auth.tenantId,
      adapterOptions,
      adapterSecretFields(container),
      current.adapterOptions,
    )
  } catch (err) {
    if (!isEncryptionUnavailableError(err)) throw err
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
  const { adapterOptions: storedAdapterOptions, encrypted, unreadableStoredSecret } = sealed
  if (unreadableStoredSecret) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'agent_orchestrator.settings.webSearch.unreadableStoredSecret',
          'A saved search adapter key could not be decrypted. Restore the tenant encryption key or replace the adapter key.',
        ),
      },
      { status: 503 },
    )
  }
  if (!encrypted) {
    logger.warn(
      'Tenant data encryption is unavailable; web-search adapter credentials are stored in plaintext',
      { tenantId: auth.tenantId },
    )
  }

  try {
    await enforceCommandOptimisticLockWithGuards(container, {
      ...lockTarget,
      current: await readTenantVersion(service, auth.tenantId),
    })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }

  const saved = (await service.setValue(
    WEB_SEARCH_CONFIG_MODULE,
    WEB_SEARCH_CONFIG_NAME,
    {
      ...(storedPolicy.success ? storedPolicy.data : {}),
      ...incomingPolicy,
      // `current.guardrails` carries the env-resolved `allowPrivateHosts`;
      // persisting it would write an instance value into a tenant row that
      // nothing reads, which reads as authoritative and is not.
      guardrails: stripInstanceOnlyGuardrails({ ...current.guardrails, ...(incomingGuardrails ?? {}) }),
      adapterOptions: storedAdapterOptions,
    },
    { tenantId: auth.tenantId },
  )) as { updatedAt?: string } | null | undefined

  // A saved key, base URL or enabled flag can change what a probe would answer,
  // so the cached health rows this tenant is serving stop being true the moment
  // the write lands. Dropping them is cheaper than showing a stale green.
  await invalidateWebSearchHealthCache(container, auth.tenantId)

  const settings = await resolveWebSearchSettings(container, auth.tenantId)
  const { installed } = catalogue(container, settings)
  return NextResponse.json({
    policy: settings.policy,
    guardrails: settings.guardrails,
    source: settings.source,
    installed,
    secretsEncrypted: encrypted && (await canEncryptSecrets(container, auth.tenantId ?? null)),
    secretsWithoutKey: describeSecretsWithoutKey(),
    updatedAt: saved?.updatedAt ?? null,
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
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Agent web-search settings',
  methods: {
    GET: {
      summary: 'Read the resolved web-search policy and installed adapter catalogue',
      description:
        'Returns the tenant-resolved policy (env default overlaid with the tenant row), the guardrails, and every installed adapter package. Gated by agent_orchestrator.agents.view.',
      responses: [{ status: 200, description: 'Resolved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Missing agent_orchestrator.agents.view', schema: z.object({ error: z.string() }) },
      ],
    },
    PUT: {
      summary: 'Save the tenant web-search policy',
      description:
        'Writes the tenant-scoped policy row. Validated against the engine policy schema; unknown adapters are accepted so a policy can be written before its package is installed. Send the loaded `updatedAt` in the x-om-ext-optimistic-lock-expected-updated-at header to reject a stale save; while `updatedAt` is null, send 1970-01-01T00:00:00.000Z.',
      responses: [{ status: 200, description: 'Saved settings', schema: settingsResponseSchema }],
      errors: [
        { status: 400, description: 'Invalid settings, missing tenant, or masked credentials echoed while changing an adapter URL', schema: z.object({ error: z.string() }) },
        { status: 401, description: 'Unauthorized', schema: z.object({ error: z.string() }) },
        { status: 403, description: 'Missing agent_orchestrator.agents.manage', schema: z.object({ error: z.string() }) },
        { status: 409, description: 'The settings changed since the version sent in the optimistic-lock header', schema: z.object({ error: z.string(), code: z.literal('optimistic_lock_conflict'), currentUpdatedAt: z.string(), expectedUpdatedAt: z.string() }) },
        { status: 503, description: 'Config store unavailable, the tenant encryption key is unavailable for a secret value (code ENCRYPTION_UNAVAILABLE), or a retained credential is sealed under a key that is no longer readable', schema: z.object({ error: z.string(), code: z.string().optional() }) },
      ],
    },
  },
}
