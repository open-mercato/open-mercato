import type { AwilixContainer } from 'awilix'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  describeOptionsSchema,
  filterDescribedOptions,
  findUndescribedOptionKeys,
  resolveAdapterModules,
  SECRET_PLACEHOLDER,
  searchPolicySchema,
  unmaskSecrets,
  type AdapterModuleRegistry,
  type AdapterRegistryEntry,
  type OptionField,
} from '@open-mercato/web-research'
import type { StoredWebSearchSettingsPatch } from './policy'
import { resolveWebSearchSettingsFromStored } from './policy'
import { adapterSecretFields, encryptAdapterSecrets, type AdapterSecretFields } from './secretStorage'

const CREDENTIAL_FIELD_WORD = /(^|_)(api_?key|key|token|secret|password|passwd|credential)s?(_|$)/

export type WebSearchRegistryState = {
  readonly registry: AdapterModuleRegistry
  readonly missing: boolean
}

export function resolveWebSearchRegistryState(container: AwilixContainer): WebSearchRegistryState {
  try {
    const entries = container.resolve('webResearchAdapterEntries') as AdapterRegistryEntry[] | undefined
    return { registry: resolveAdapterModules(entries ?? []), missing: false }
  } catch {
    return { registry: resolveAdapterModules([]), missing: true }
  }
}

export function loadWebSearchRegistry(container: AwilixContainer) {
  return resolveWebSearchRegistryState(container).registry
}

/**
 * Refuses a write or undo that would silently erase stored adapter options
 * because the adapter registry is unavailable in this container or an adapter
 * with stored options failed to load (`registry.rejected`).
 */
export async function assertStoredAdapterOptionsSafeToMutate(
  rawStoredAdapterOptions: unknown,
  registryState: WebSearchRegistryState,
): Promise<void> {
  const storedRecord = asRecord(rawStoredAdapterOptions)
  if (!storedRecord) return
  const storedIds = Object.keys(storedRecord)
  if (storedIds.length === 0) return

  const loadedIds = new Set(registryState.registry.loaded.map((entry) => entry.module.id))
  const hasUnloadedStoredAdapter = Object.entries(storedRecord).some(([id, rawOptions]) => {
    if (loadedIds.has(id)) return false
    const options = asRecord(rawOptions)
    return options !== null && Object.keys(options).length > 0
  })
  if (!hasUnloadedStoredAdapter) return

  // `resolveAdapterModules` records `id: null` for malformed or version-mismatched
  // descriptors, so any rejection alongside an unloaded stored adapter means we
  // cannot distinguish an intentionally uninstalled adapter from a failed load.
  const blockedByRegistry =
    registryState.missing ||
    registryState.registry.loaded.length === 0 ||
    registryState.registry.rejected.length > 0
  if (!blockedByRegistry) return

  const { translate } = await resolveTranslations()
  throw new CrudHttpError(503, {
    error: translate(
      'agent_orchestrator.webSearch.errors.adapterRegistryUnavailable',
      'Web-search adapter registry is unavailable or incomplete, so stored adapter settings cannot be updated safely.',
    ),
  })
}

/**
 * Drops the guardrails a tenant row must never hold. Today that is
 * `allowPrivateHosts` — see `guardrailsSchema` in `policy.ts` for why it is an
 * instance decision.
 */
export function stripInstanceOnlyGuardrails(guardrails: Record<string, unknown>): Record<string, unknown> {
  const { allowPrivateHosts: _instanceOnly, ...writable } = guardrails
  return writable
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function isSecretField(fields: AdapterSecretFields, adapterId: string, name: string): boolean {
  if ((fields[adapterId] ?? []).some((field) => field.secret === true && field.name === name)) return true
  return CREDENTIAL_FIELD_WORD.test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())
}

/**
 * The stored document with every adapter credential replaced by the mask: what
 * audit snapshots, undo payloads and redo inputs carry, so no adapter key (sealed
 * or, without a tenant key, in plaintext) is kept in the action log. A field is a
 * credential when the adapter declares it secret or its name looks like one.
 */
export function redactWebSearchSecrets(value: unknown, fields: AdapterSecretFields): unknown {
  const document = asRecord(value)
  if (!document) return value ?? null
  const adapterOptions = asRecord(document.adapterOptions)
  if (!adapterOptions) return document
  const redacted: Record<string, unknown> = {}
  for (const [adapterId, rawOptions] of Object.entries(adapterOptions)) {
    const options = asRecord(rawOptions)
    if (!options) {
      redacted[adapterId] = rawOptions
      continue
    }
    redacted[adapterId] = Object.fromEntries(
      Object.entries(options).map(([name, fieldValue]) => [
        name,
        isSecretField(fields, adapterId, name) && typeof fieldValue === 'string' && fieldValue.length > 0
          ? SECRET_PLACEHOLDER
          : fieldValue,
      ]),
    )
  }
  return { ...document, adapterOptions: redacted }
}

/**
 * Restores a redacted document over the stored one: every masked credential
 * takes the stored value of the same adapter field, so an undo never writes a
 * credential from history.
 */
export function restoreRedactedWebSearchSecrets(
  redactedBefore: unknown,
  currentValue: unknown,
  describedFields?: Readonly<Record<string, readonly OptionField[]>>,
): unknown {
  const document = asRecord(redactedBefore)
  if (!document) return redactedBefore ?? null
  const adapterOptions = asRecord(document.adapterOptions)
  if (!adapterOptions) return document
  const currentOptions = asRecord(asRecord(currentValue)?.adapterOptions) ?? {}
  const restored: Record<string, unknown> = {}
  for (const [adapterId, rawOptions] of Object.entries(adapterOptions)) {
    if (describedFields && !Object.hasOwn(describedFields, adapterId)) continue
    const options = asRecord(rawOptions)
    if (!options) {
      if (!describedFields) restored[adapterId] = rawOptions
      continue
    }
    const live = asRecord(currentOptions[adapterId]) ?? {}
    const next: Record<string, unknown> = {}
    for (const [name, fieldValue] of Object.entries(options)) {
      if (fieldValue !== SECRET_PLACEHOLDER) next[name] = fieldValue
      else if (Object.hasOwn(live, name)) next[name] = live[name]
    }
    restored[adapterId] = describedFields
      ? filterDescribedOptions(next, describedFields[adapterId])
      : next
  }
  return { ...document, adapterOptions: restored }
}

/** The save body with every adapter credential masked; replaying it keeps the stored keys. */
export function redactWebSearchPatch(
  patch: StoredWebSearchSettingsPatch,
  fields: AdapterSecretFields,
): StoredWebSearchSettingsPatch {
  if (!patch.adapterOptions) return patch
  const redacted = redactWebSearchSecrets({ adapterOptions: patch.adapterOptions }, fields) as {
    adapterOptions: StoredWebSearchSettingsPatch['adapterOptions']
  }
  return { ...patch, adapterOptions: redacted.adapterOptions }
}

function credentialsDiffer(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  fields: AdapterSecretFields,
): boolean {
  const adapterIds = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const adapterId of adapterIds) {
    const left = asRecord(before[adapterId]) ?? {}
    const right = asRecord(after[adapterId]) ?? {}
    const names = new Set([...Object.keys(left), ...Object.keys(right)])
    for (const name of names) {
      if (!isSecretField(fields, adapterId, name)) continue
      if ((left[name] ?? null) !== (right[name] ?? null)) return true
    }
  }
  return false
}

export type MergedWebSearchSettings = {
  value: Record<string, unknown>
  encrypted: boolean
  credentialsChanged: boolean
}

/**
 * Builds the document a save writes from the stored one (the tenant row read
 * under the write lock, else the inherited instance row) and the request body.
 *
 * A partial update: every key the body omits keeps its stored value, so each
 * section of the settings page can own its own Save button. Adapter options are
 * merged per adapter, and a masked credential echoed back by the form keeps the
 * stored key. Credentials are sealed last, so everything above works in
 * plaintext and only the row is ciphertext.
 */
export async function mergeWebSearchSettingsPatch(input: {
  container: AwilixContainer
  tenantId: string
  stored: Record<string, unknown> | null
  source: 'tenant' | 'instance'
  patch: StoredWebSearchSettingsPatch
}): Promise<MergedWebSearchSettings> {
  const { container, tenantId, stored, source, patch } = input
  const registryState = resolveWebSearchRegistryState(container)
  await assertStoredAdapterOptionsSafeToMutate(stored?.adapterOptions, registryState)
  const current = await resolveWebSearchSettingsFromStored(container, tenantId, stored, source)
  const { registry } = registryState
  const fieldsByAdapter = new Map<string, readonly OptionField[]>(
    registry.loaded.map((entry) => [entry.module.id, describeOptionsSchema(entry.module)]),
  )
  const incomingOptions = (patch.adapterOptions ?? {}) as Record<string, Record<string, unknown>>

  if (
    Object.keys(incomingOptions).length > 0 &&
    (registryState.missing || registry.loaded.length === 0)
  ) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(503, {
      error: translate(
        'agent_orchestrator.webSearch.errors.adapterRegistryUnavailable',
        'Web-search adapter registry is unavailable or incomplete, so stored adapter settings cannot be updated safely.',
      ),
    })
  }

  for (const [adapterId, rawIncoming] of Object.entries(incomingOptions)) {
    const fields = fieldsByAdapter.get(adapterId)
    if (!fields) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate(
          'agent_orchestrator.webSearch.errors.unknownAdapterOptions',
          'Cannot configure options for unknown adapter "{adapter}".',
          { adapter: adapterId },
        ),
      })
    }
    const incoming = asRecord(rawIncoming)
    if (!incoming) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate(
          'agent_orchestrator.webSearch.errors.unsupportedAdapterOption',
          'Unsupported option "{option}" for adapter "{adapter}".',
          { adapter: adapterId, option: adapterId },
        ),
      })
    }
    const unsupported = findUndescribedOptionKeys(incoming, fields)
    if (unsupported.length > 0) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate(
          'agent_orchestrator.webSearch.errors.unsupportedAdapterOption',
          'Unsupported option "{option}" for adapter "{adapter}".',
          { adapter: adapterId, option: unsupported[0] },
        ),
      })
    }
  }

  const adapterOptions: Record<string, unknown> = {}
  for (const [adapterId, rawStored] of Object.entries(current.adapterOptions)) {
    const fields = fieldsByAdapter.get(adapterId)
    const storedRecord = asRecord(rawStored)
    if (!fields || !storedRecord) continue
    adapterOptions[adapterId] = filterDescribedOptions(storedRecord, fields)
  }

  for (const entry of registry.loaded) {
    if (!Object.hasOwn(incomingOptions, entry.module.id)) continue
    const incoming = asRecord(incomingOptions[entry.module.id])
    if (!incoming) continue
    const storedOptions = (adapterOptions[entry.module.id] as Record<string, unknown> | undefined) ?? {}
    const fields = fieldsByAdapter.get(entry.module.id) ?? []
    const urlChanged = fields.some(
      (field) => (field.format === 'url' || /url$/i.test(field.name)) && incoming[field.name] !== storedOptions[field.name],
    )
    if (urlChanged && fields.some((field) => field.secret && incoming[field.name] === SECRET_PLACEHOLDER)) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate(
          'agent_orchestrator.webSearch.errors.reenterCredentials',
          'Re-enter credentials when changing an adapter URL.',
        ),
      })
    }
    adapterOptions[entry.module.id] = filterDescribedOptions(
      unmaskSecrets(incoming, storedOptions, fields),
      fields,
    )
  }

  const { guardrails: incomingGuardrails, adapterOptions: _replacedAbove, ...incomingPolicy } = patch
  const storedPolicy = searchPolicySchema.safeParse(stored ?? {})
  const secretFields = adapterSecretFields(container)
  const sealed = await encryptAdapterSecrets(container, tenantId, adapterOptions, secretFields, current.adapterOptions)
  if (sealed.unreadableStoredSecret) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(503, {
      error: translate(
        'agent_orchestrator.settings.webSearch.unreadableStoredSecret',
        'A saved search adapter key could not be decrypted. Restore the tenant encryption key or replace the adapter key.',
      ),
    })
  }
  const rawStoredOptions = asRecord(stored?.adapterOptions) ?? {}
  const removedUninstalledCredential = Object.entries(rawStoredOptions).some(([adapterId, rawOptions]) => {
    if (fieldsByAdapter.has(adapterId)) return false
    const options = asRecord(rawOptions)
    if (!options) return false
    return Object.entries(options).some(
      ([name, value]) => isSecretField(secretFields, adapterId, name) && typeof value === 'string' && value.length > 0,
    )
  })
  return {
    value: {
      ...(storedPolicy.success ? storedPolicy.data : {}),
      ...incomingPolicy,
      guardrails: stripInstanceOnlyGuardrails({ ...current.guardrails, ...(incomingGuardrails ?? {}) }),
      adapterOptions: sealed.adapterOptions,
    },
    encrypted: sealed.encrypted,
    credentialsChanged:
      removedUninstalledCredential || credentialsDiffer(current.adapterOptions, adapterOptions, secretFields),
  }
}
