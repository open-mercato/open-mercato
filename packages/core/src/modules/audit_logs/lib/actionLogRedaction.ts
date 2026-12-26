import type { EntityManager } from '@mikro-orm/postgresql'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'

type SoftResolver = {
  resolve: <R = unknown>(name: string) => R
  hasRegistration?: (name: string) => boolean
}

/**
 * Per-module local soft-resolve helper — see `packages/core/AGENTS.md` §
 * Cross-Module Coupling. A module simply not registering `name` (its
 * provider is absent, e.g. the owning module is disabled) is expected and
 * not reported. A registered token that fails to resolve — a broken
 * provider — is NOT indistinguishable from absence: it is reported, since
 * silently treating it as "absent" would hide a real initialization failure
 * behind the same fail-closed suppression.
 */
function tryResolve<T>(resolver: SoftResolver, name: string): T | undefined {
  if (typeof resolver.hasRegistration === 'function' && !resolver.hasRegistration(name)) return undefined
  try {
    return resolver.resolve<T>(name)
  } catch (err) {
    getTelemetryRuntime()?.reportError(err, {
      module: 'audit_logs',
      code: 'audit_logs.redaction_provider_resolve_failed',
    })
    return undefined
  }
}

export type ActionLogRedactionContext = unknown

export type ActionLogRedactionProvider<Context = ActionLogRedactionContext> = {
  loadContext: (
    em: EntityManager,
    scope: { tenantId: string; organizationId: string | null },
    viewerUserId: string | null,
    entries: ReadonlyArray<{
      resourceKind?: string | null
      resourceId?: string | null
      tenantId?: string | null
      organizationId?: string | null
      snapshotBefore?: unknown
      snapshotAfter?: unknown
      changesJson?: unknown
    }>,
  ) => Promise<Context>
  redactEntry: (entry: ActionLog, ctx: Context) => ActionLog
}

// Keep the protected prefix here so historical rows remain protected when
// the owning module is disabled. Note: release/v0.9.x does not register the
// CRM `customers.` provider (#8978), so only `messages.` is listed here to
// avoid suppressing unrelated CRM audit payloads.
const VIEWER_RESTRICTED_PREFIX = 'messages.'
const VIEWER_RESTRICTED_EXACT = 'messages'

function matchesResourcePrefix(resourceKind: string | null | undefined, prefix: string): boolean {
  if (!resourceKind) return false
  if (resourceKind.startsWith(prefix)) return true
  return prefix === VIEWER_RESTRICTED_PREFIX && resourceKind === VIEWER_RESTRICTED_EXACT
}

const protectedResourceProviders = [
  [VIEWER_RESTRICTED_PREFIX, 'actionLogRedactionProvider.messages'],
] as const

<<<<<<< HEAD
=======
const ADDRESS_VALUE_RESOURCE_KINDS = new Set([
  'customers.address', 'customers.person', 'customers.company',
  'sales.document_address', 'sales.order', 'sales.quote',
])

const SALES_PROVIDER_SECRET_RESOURCE_KINDS = new Set([
  'sales.payment-method',
  'sales.shipping-method',
  'sales.order',
  'sales.quote',
])

const KNOWN_PROVIDER_SECRET_KEYS = new Set([
  'secret',
  'secretkey',
  'webhooksecret',
  'apikey',
  'apisecret',
  'clientsecret',
  'privatekey',
  'signingsecret',
  'signingkey',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'authtoken',
  'sessiontoken',
  'sastoken',
  'password',
  'passphrase',
  'secretaccesskey',
  'accesskeyid',
  'accountkey',
  'connectionstring',
  'credentialsjson',
  'token',
])

const PROVIDER_SECRET_SUFFIX_PATTERN =
  /(?:secret|secretkey|password|passphrase|privatekey|apikey|apisecret|accesstoken|refreshtoken|authtoken|bearertoken|signingkey|signingsecret|clientsecret|credentials|token)$/

const PROVIDER_SECRET_PREFIX_PATTERN = /^secret/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function isProviderSecretKey(key: string): boolean {
  const normalized = key.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!normalized) return false
  if (KNOWN_PROVIDER_SECRET_KEYS.has(normalized)) return true
  return PROVIDER_SECRET_SUFFIX_PATTERN.test(normalized) || PROVIDER_SECRET_PREFIX_PATTERN.test(normalized)
}

function stripProviderSecretsDeep(
  value: unknown,
  seen = new WeakSet<object>(),
): { value: unknown; strippedAny: boolean } {
  if (value === null || value === undefined || typeof value !== 'object' || value instanceof Date) {
    return { value, strippedAny: false }
  }
  if (seen.has(value)) return { value: null, strippedAny: true }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let strippedAny = false
      const next = value.map((item) => {
        const res = stripProviderSecretsDeep(item, seen)
        if (res.strippedAny) strippedAny = true
        return res.value
      })
      return { value: next, strippedAny }
    }
    const out: Record<string, unknown> = {}
    let strippedAny = false
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isProviderSecretKey(key)) {
        strippedAny = true
        continue
      }
      if (isPlainRecord(child)) {
        const hadKeys = Object.keys(child).length > 0
        const res = stripProviderSecretsDeep(child, seen)
        if (res.strippedAny) strippedAny = true
        if (res.strippedAny && hadKeys && isPlainRecord(res.value) && Object.keys(res.value).length === 0) {
          continue
        }
        out[key] = res.value
      } else {
        const res = stripProviderSecretsDeep(child, seen)
        if (res.strippedAny) strippedAny = true
        out[key] = res.value
      }
    }
    return { value: out, strippedAny }
  } finally {
    seen.delete(value)
  }
}

function sanitizeAuditProviderSettings(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null
  const { value: cleaned } = stripProviderSecretsDeep(value)
  if (!isPlainRecord(cleaned) || Object.keys(cleaned).length === 0) return null
  return cleaned
}

function sanitizeAuditMethodMetadata(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'providerSettings' || key === 'provider_settings') {
      const cleaned = sanitizeAuditProviderSettings(child)
      if (cleaned) out[key] = cleaned
      continue
    }
    if (isProviderSecretKey(key)) continue
    if (isPlainRecord(child)) {
      const hadKeys = Object.keys(child).length > 0
      const res = stripProviderSecretsDeep(child)
      if (res.strippedAny && hadKeys && isPlainRecord(res.value) && Object.keys(res.value).length === 0) {
        continue
      }
      out[key] = res.value
    } else {
      out[key] = stripProviderSecretsDeep(child).value
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function sanitizeAuditMethodSnapshot(value: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(value)) return null
  const rawFromRoot = isPlainRecord(value.providerSettings)
    ? value.providerSettings
    : isPlainRecord(value.provider_settings)
      ? value.provider_settings
      : null
  const rawFromMeta = isPlainRecord(value.metadata)
    ? isPlainRecord(value.metadata.providerSettings)
      ? value.metadata.providerSettings
      : isPlainRecord(value.metadata.provider_settings)
        ? value.metadata.provider_settings
        : null
    : null
  const sanitizedSettings = sanitizeAuditProviderSettings(rawFromRoot ?? rawFromMeta)
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (key === 'metadata' || key === 'providerSettings' || key === 'provider_settings') continue
    if (isProviderSecretKey(key)) continue
    if (isPlainRecord(child)) {
      const hadKeys = Object.keys(child).length > 0
      const res = stripProviderSecretsDeep(child)
      if (res.strippedAny && hadKeys && isPlainRecord(res.value) && Object.keys(res.value).length === 0) {
        continue
      }
      out[key] = res.value
    } else {
      out[key] = stripProviderSecretsDeep(child).value
    }
  }
  if (sanitizedSettings) out.providerSettings = sanitizedSettings
  return out
}

function isProviderCalculatorKey(key: unknown): boolean {
  return typeof key === 'string' && (key.startsWith('payment-provider:') || key.startsWith('shipping-provider:'))
}

function sanitizeAuditAdjustmentEntry(adj: unknown): unknown {
  if (!isPlainRecord(adj)) return adj
  const calculatorKey = adj.calculatorKey ?? adj.calculator_key
  if (!isProviderCalculatorKey(calculatorKey) || !isPlainRecord(adj.metadata)) return adj
  const hadKeys = Object.keys(adj.metadata).length > 0
  const { value, strippedAny } = stripProviderSecretsDeep(adj.metadata)
  const nextMeta =
    strippedAny && hadKeys && isPlainRecord(value) && Object.keys(value).length === 0
      ? null
      : (value as Record<string, unknown> | null)
  return { ...adj, metadata: nextMeta }
}

function sanitizeSalesAuditChangeBranch(
  entry: unknown,
  sanitize: (value: unknown) => unknown,
): unknown {
  if (!isPlainRecord(entry)) return sanitize(entry)
  if ('from' in entry || 'to' in entry) {
    return {
      ...entry,
      ...('from' in entry ? { from: sanitize(entry.from) } : {}),
      ...('to' in entry ? { to: sanitize(entry.to) } : {}),
    }
  }
  return sanitize(entry)
}

function hasSecretPathSegment(path: string): boolean {
  const segments = path.split('.').filter(Boolean)
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]
    if (
      (segment === 'paymentMethodSnapshot' ||
        segment === 'payment_method_snapshot' ||
        segment === 'shippingMethodSnapshot' ||
        segment === 'shipping_method_snapshot') &&
      segments[i + 1] === 'metadata'
    ) {
      return true
    }
    if (isProviderSecretKey(segment)) return true
  }
  return false
}

function sanitizeSalesAuditObject(
  resourceKind: string,
  value: unknown,
  isChanges: boolean,
): unknown {
  if (!isPlainRecord(value)) return value
  const isMethod = resourceKind === 'sales.payment-method' || resourceKind === 'sales.shipping-method'

  if (isChanges) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (hasSecretPathSegment(key)) continue
      if (
        isMethod &&
        (key === 'providerSettings' ||
          key === 'provider_settings' ||
          key.endsWith('.providerSettings') ||
          key.endsWith('.provider_settings'))
      ) {
        out[key] = sanitizeSalesAuditChangeBranch(entry, sanitizeAuditProviderSettings)
        continue
      }
      if (isMethod && key === 'metadata') {
        out[key] = sanitizeSalesAuditChangeBranch(entry, sanitizeAuditMethodMetadata)
        continue
      }
      if (
        key === 'paymentMethodSnapshot' ||
        key === 'payment_method_snapshot' ||
        key === 'shippingMethodSnapshot' ||
        key === 'shipping_method_snapshot' ||
        key.endsWith('.paymentMethodSnapshot') ||
        key.endsWith('.payment_method_snapshot') ||
        key.endsWith('.shippingMethodSnapshot') ||
        key.endsWith('.shipping_method_snapshot')
      ) {
        out[key] = sanitizeSalesAuditChangeBranch(entry, sanitizeAuditMethodSnapshot)
        continue
      }
      if (key === 'adjustments') {
        out[key] = sanitizeSalesAuditChangeBranch(entry, (branch) =>
          Array.isArray(branch) ? branch.map(sanitizeAuditAdjustmentEntry) : branch,
        )
        continue
      }
      out[key] = entry
    }
    return out
  }

  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (isMethod) {
      if (key === 'providerSettings' || key === 'provider_settings') {
        out[key] = sanitizeAuditProviderSettings(child)
        continue
      }
      if (key === 'metadata') {
        out[key] = sanitizeAuditMethodMetadata(child)
        continue
      }
      if (key === 'undo' && isPlainRecord(child)) {
        const nextUndo: Record<string, unknown> = {}
        for (const [undoKey, undoVal] of Object.entries(child)) {
          nextUndo[undoKey] = sanitizeSalesAuditObject(resourceKind, undoVal, false)
        }
        out[key] = nextUndo
        continue
      }
      if ((key === 'before' || key === 'after' || key === '__redoInput') && isPlainRecord(child)) {
        out[key] = sanitizeSalesAuditObject(resourceKind, child, false)
        continue
      }
      if (isProviderSecretKey(key)) continue
      out[key] = child
      continue
    }
    if (
      key === 'paymentMethodSnapshot' ||
      key === 'payment_method_snapshot' ||
      key === 'shippingMethodSnapshot' ||
      key === 'shipping_method_snapshot'
    ) {
      out[key] = sanitizeAuditMethodSnapshot(child)
      continue
    }
    if (key === 'adjustments' && Array.isArray(child)) {
      out[key] = child.map(sanitizeAuditAdjustmentEntry)
      continue
    }
    if (key === 'body' && isPlainRecord(child)) {
      out[key] = sanitizeAuditAdjustmentEntry(child)
      continue
    }
    if ((key === 'order' || key === 'quote' || key === 'before' || key === 'after' || key === 'undo' || key === '__redoInput') && isPlainRecord(child)) {
      out[key] = sanitizeSalesAuditObject(resourceKind, child, false)
      continue
    }
    out[key] = child
  }
  return out
}

export function omitSalesProviderSecrets<T extends Pick<ActionLog, 'snapshotBefore' | 'snapshotAfter' | 'changesJson'> & { commandPayload?: unknown }>(
  resourceKind: string | null | undefined,
  entry: T,
): T {
  if (!resourceKind || !SALES_PROVIDER_SECRET_RESOURCE_KINDS.has(resourceKind)) return entry
  return {
    ...entry,
    snapshotBefore: sanitizeSalesAuditObject(resourceKind, entry.snapshotBefore, false) as ActionLog['snapshotBefore'],
    snapshotAfter: sanitizeSalesAuditObject(resourceKind, entry.snapshotAfter, false) as ActionLog['snapshotAfter'],
    changesJson: sanitizeSalesAuditObject(resourceKind, entry.changesJson, true) as ActionLog['changesJson'],
    ...('commandPayload' in entry
      ? { commandPayload: sanitizeSalesAuditObject(resourceKind, entry.commandPayload, false) }
      : {}),
  }
}

function omitAddressValueBags(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitAddressValueBags)
  if (value == null || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value)
    .filter(([path]) => !path.split('.').some((segment) => segment === 'addressCustomValues'))
    .map(([key, child]) => [key, omitAddressValueBags(child)]))
}

export function omitAuditAddressValues<T extends Pick<ActionLog, 'snapshotBefore' | 'snapshotAfter' | 'changesJson'>>(
  resourceKind: string | null | undefined,
  entry: T,
): T {
  const withoutSecrets = omitSalesProviderSecrets(resourceKind, entry)
  if (!resourceKind || !ADDRESS_VALUE_RESOURCE_KINDS.has(resourceKind)) return withoutSecrets
  return {
    ...withoutSecrets,
    snapshotBefore: omitAddressValueBags(withoutSecrets.snapshotBefore) as ActionLog['snapshotBefore'],
    snapshotAfter: omitAddressValueBags(withoutSecrets.snapshotAfter) as ActionLog['snapshotAfter'],
    changesJson: omitAddressValueBags(withoutSecrets.changesJson) as ActionLog['changesJson'],
  }
}

>>>>>>> 0ff7f66c8e (fix(sales): strip payment and shipping provider secrets from snapshots and audit logs (#13924) (#14248))
export function requiresAuditPayloadViewer(resourceKind: string): boolean {
  return matchesResourcePrefix(resourceKind, VIEWER_RESTRICTED_PREFIX)
}

export function suppressActionLogPayload(entry: ActionLog): ActionLog {
  return {
    ...entry,
    snapshotBefore: null,
    snapshotAfter: null,
    changesJson: null,
  }
}

export async function redactActionLogEntries(
  container: SoftResolver,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  viewerUserId: string | null,
  entries: ActionLog[],
): Promise<ActionLog[]> {
  const result = entries.slice()
  for (const [prefix, providerKey] of protectedResourceProviders) {
    const matching = entries.flatMap((entry, index) => matchesResourcePrefix(entry.resourceKind, prefix) ? [index] : [])
    if (matching.length === 0) continue
    const provider = tryResolve<ActionLogRedactionProvider>(container, providerKey)
    if (!provider) {
      for (const index of matching) result[index] = suppressActionLogPayload(entries[index])
      continue
    }
    try {
      const context = await provider.loadContext(em, scope, viewerUserId, matching.map((index) => entries[index]))
      for (const index of matching) result[index] = provider.redactEntry(entries[index], context)
    } catch (err) {
      getTelemetryRuntime()?.reportError(err, {
        module: 'audit_logs',
        code: 'audit_logs.redaction_provider_failed',
      })
      for (const index of matching) result[index] = suppressActionLogPayload(entries[index])
    }
  }
  return result
}
