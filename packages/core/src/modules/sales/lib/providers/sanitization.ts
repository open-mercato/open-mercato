import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import type { ActionLogRedactor } from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { isRecord } from '@open-mercato/shared/lib/utils'
import { getPaymentProvider, getShippingProvider } from './registry'

export type SalesProviderKind = 'payment' | 'shipping'

const KNOWN_SECRET_SETTING_KEYS = new Set<string>([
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

const SECRET_KEY_SUFFIX_PATTERN =
  /(?:secret|secretkey|password|passphrase|privatekey|apikey|apisecret|accesstoken|refreshtoken|authtoken|bearertoken|signingkey|signingsecret|clientsecret|credentials|token)$/

const SECRET_KEY_PREFIX_PATTERN = /^secret/

const PAYMENT_PROVIDER_PREFIX = 'payment-provider:'
const SHIPPING_PROVIDER_PREFIX = 'shipping-provider:'

const SALES_AUDIT_RESOURCE_KINDS = new Set<string>([
  'sales.payment-method',
  'sales.shipping-method',
  'sales.order',
  'sales.quote',
])

export function normalizeSettingKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function isLikelySecretSettingKey(key: string): boolean {
  const normalized = normalizeSettingKey(key)
  if (!normalized) return false
  if (KNOWN_SECRET_SETTING_KEYS.has(normalized)) return true
  return SECRET_KEY_SUFFIX_PATTERN.test(normalized) || SECRET_KEY_PREFIX_PATTERN.test(normalized)
}

export function getDeclaredSecretSettingKeys(
  kind: SalesProviderKind,
  providerKey: string | null | undefined,
): Set<string> {
  const keys = new Set<string>()
  if (!providerKey) return keys
  const provider =
    kind === 'payment' ? getPaymentProvider(providerKey) : getShippingProvider(providerKey)
  const fields = provider?.settings?.fields
  if (!Array.isArray(fields)) return keys
  for (const field of fields) {
    if (field.type === 'secret' && typeof field.key === 'string' && field.key.trim().length > 0) {
      keys.add(field.key)
      keys.add(normalizeSettingKey(field.key))
    }
  }
  return keys
}

export function isSecretSettingKey(key: string, declaredSecrets?: ReadonlySet<string>): boolean {
  if (declaredSecrets && (declaredSecrets.has(key) || declaredSecrets.has(normalizeSettingKey(key)))) {
    return true
  }
  return isLikelySecretSettingKey(key)
}

function stripSecretsRecursive(
  value: unknown,
  declaredSecrets: ReadonlySet<string>,
  seen = new WeakSet<object>(),
): { value: unknown; strippedAny: boolean } {
  if (value === null || value === undefined || typeof value !== 'object' || value instanceof Date) {
    return { value, strippedAny: false }
  }
  if (seen.has(value)) {
    return { value: null, strippedAny: true }
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      let strippedAny = false
      const next = value.map((item) => {
        const res = stripSecretsRecursive(item, declaredSecrets, seen)
        if (res.strippedAny) strippedAny = true
        return res.value
      })
      return { value: next, strippedAny }
    }
    const entries = Object.entries(value as Record<string, unknown>)
    const out: Record<string, unknown> = {}
    let strippedAny = false
    for (const [key, child] of entries) {
      if (isSecretSettingKey(key, declaredSecrets)) {
        strippedAny = true
        continue
      }
      if (isRecord(child)) {
        const childEntries = Object.keys(child)
        const res = stripSecretsRecursive(child, declaredSecrets, seen)
        if (res.strippedAny) strippedAny = true
        if (
          res.strippedAny &&
          childEntries.length > 0 &&
          isRecord(res.value) &&
          Object.keys(res.value).length === 0
        ) {
          continue
        }
        out[key] = res.value
      } else {
        const res = stripSecretsRecursive(child, declaredSecrets, seen)
        if (res.strippedAny) strippedAny = true
        out[key] = res.value
      }
    }
    return { value: out, strippedAny }
  } finally {
    seen.delete(value)
  }
}

function collectDeclaredSecretSettingKeys(
  kind: SalesProviderKind,
  providerKeys: ReadonlyArray<string | null | undefined>,
): Set<string> {
  const keys = new Set<string>()
  for (const providerKey of providerKeys) {
    if (!providerKey) continue
    for (const secretKey of getDeclaredSecretSettingKeys(kind, providerKey)) {
      keys.add(secretKey)
    }
  }
  return keys
}

function sanitizeProviderSettingsWithDeclared(
  declaredSecrets: ReadonlySet<string>,
  settings: unknown,
): Record<string, unknown> | null {
  if (!isRecord(settings)) return null
  const { value } = stripSecretsRecursive(settings, declaredSecrets)
  if (!isRecord(value) || Object.keys(value).length === 0) return null
  return value
}

export function sanitizeProviderSettings(
  kind: SalesProviderKind,
  providerKey: string | null | undefined,
  settings: unknown,
): Record<string, unknown> | null {
  if (!isRecord(settings)) return null
  const declaredSecrets = getDeclaredSecretSettingKeys(kind, providerKey)
  return sanitizeProviderSettingsWithDeclared(declaredSecrets, settings)
}

function sanitizeMethodMetadataWithDeclared(
  declaredSecrets: ReadonlySet<string>,
  metadata: unknown,
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'providerSettings' || key === 'provider_settings') {
      const sanitizedSettings = sanitizeProviderSettingsWithDeclared(declaredSecrets, value)
      if (sanitizedSettings) {
        out[key] = sanitizedSettings
      }
      continue
    }
    if (isSecretSettingKey(key, declaredSecrets)) {
      continue
    }
    if (isRecord(value)) {
      const hadKeys = Object.keys(value).length > 0
      const res = stripSecretsRecursive(value, declaredSecrets)
      if (res.strippedAny && hadKeys && isRecord(res.value) && Object.keys(res.value).length === 0) {
        continue
      }
      out[key] = res.value
    } else {
      const res = stripSecretsRecursive(value, declaredSecrets)
      out[key] = res.value
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

export function sanitizeMethodMetadata(
  kind: SalesProviderKind,
  providerKey: string | null | undefined,
  metadata: unknown,
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null
  const declaredSecrets = getDeclaredSecretSettingKeys(kind, providerKey)
  return sanitizeMethodMetadataWithDeclared(declaredSecrets, metadata)
}

export function mergeSanitizedProviderSettings(
  kind: SalesProviderKind,
  providerKey: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
  settings: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const sanitizedMeta = sanitizeMethodMetadata(kind, providerKey, metadata) ?? {}
  if (settings !== undefined) {
    // Explicit write or clear (`null` / `{}` / secrets-only) replaces prior providerSettings.
    delete sanitizedMeta.providerSettings
    delete sanitizedMeta.provider_settings
    const sanitizedSettings = sanitizeProviderSettings(kind, providerKey, settings)
    if (sanitizedSettings) {
      sanitizedMeta.providerSettings = sanitizedSettings
    }
  }
  return Object.keys(sanitizedMeta).length > 0 ? sanitizedMeta : null
}

export function readSanitizedProviderSettings(
  kind: SalesProviderKind,
  providerKey: string | null | undefined,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null
  const raw =
    isRecord(metadata.providerSettings)
      ? metadata.providerSettings
      : isRecord(metadata.provider_settings)
        ? metadata.provider_settings
        : null
  return sanitizeProviderSettings(kind, providerKey, raw)
}

export type PaymentMethodSnapshotSource = {
  id: string
  code: string
  name: string
  description?: string | null
  providerKey?: string | null
  terms?: string | null
  metadata?: Record<string, unknown> | null
}

export type ShippingMethodSnapshotSource = {
  id: string
  code: string
  name: string
  description?: string | null
  carrierCode?: string | null
  providerKey?: string | null
  serviceLevel?: string | null
  estimatedTransitDays?: number | null
  baseRateNet: string
  baseRateGross: string
  currencyCode?: string | null
  metadata?: Record<string, unknown> | null
}

/**
 * Builds a payment method snapshot using the exact non-secret field set from
 * `data-exit.ts` (`SALES_PAYMENT_METHOD_SNAPSHOT_PATHS`) plus sanitized
 * non-secret `providerSettings` needed by fee calculators. Never copies `metadata`.
 */
export function buildPaymentMethodSnapshotFromEntity(
  method: PaymentMethodSnapshotSource | null | undefined,
): Record<string, unknown> | null {
  if (!method) return null
  const providerKey = method.providerKey ?? null
  const providerSettings = readSanitizedProviderSettings('payment', providerKey, method.metadata)
  return {
    id: method.id,
    code: method.code,
    name: method.name,
    description: method.description ?? null,
    providerKey,
    terms: method.terms ?? null,
    ...(providerSettings ? { providerSettings } : {}),
  }
}

/**
 * Builds a shipping method snapshot using the exact non-secret field set from
 * `data-exit.ts` (`SALES_SHIPPING_METHOD_SNAPSHOT_PATHS`) plus sanitized
 * non-secret `providerSettings` needed by shipping calculators. Never copies `metadata`.
 */
export function buildShippingMethodSnapshotFromEntity(
  method: ShippingMethodSnapshotSource | null | undefined,
): Record<string, unknown> | null {
  if (!method) return null
  const providerKey = method.providerKey ?? null
  const providerSettings = readSanitizedProviderSettings('shipping', providerKey, method.metadata)
  return {
    id: method.id,
    code: method.code,
    name: method.name,
    description: method.description ?? null,
    carrierCode: method.carrierCode ?? null,
    providerKey,
    serviceLevel: method.serviceLevel ?? null,
    estimatedTransitDays: method.estimatedTransitDays ?? null,
    baseRateNet: method.baseRateNet,
    baseRateGross: method.baseRateGross,
    currencyCode: method.currencyCode ?? null,
    ...(providerSettings ? { providerSettings } : {}),
  }
}

/**
 * Sanitizes an existing or caller-supplied payment/shipping method snapshot.
 * Drops `metadata` (rescuing non-secret `metadata.providerSettings` if top-level
 * `providerSettings` is absent on legacy rows) and strips all secret keys.
 */
export function sanitizeMethodSnapshot(
  kind: SalesProviderKind,
  snapshot: unknown,
): Record<string, unknown> | null {
  if (!isRecord(snapshot)) return null
  const providerKey =
    typeof snapshot.providerKey === 'string'
      ? snapshot.providerKey
      : typeof snapshot.provider_key === 'string'
        ? snapshot.provider_key
        : null
  const declaredSecrets = getDeclaredSecretSettingKeys(kind, providerKey)
  const rawFromRoot = isRecord(snapshot.providerSettings)
    ? snapshot.providerSettings
    : isRecord(snapshot.provider_settings)
      ? snapshot.provider_settings
      : null
  const rawFromMetadata = isRecord(snapshot.metadata)
    ? isRecord(snapshot.metadata.providerSettings)
      ? snapshot.metadata.providerSettings
      : isRecord(snapshot.metadata.provider_settings)
        ? snapshot.metadata.provider_settings
        : null
    : null
  const sanitizedSettings = sanitizeProviderSettings(kind, providerKey, rawFromRoot ?? rawFromMetadata)

  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(snapshot)) {
    if (key === 'metadata' || key === 'providerSettings' || key === 'provider_settings') continue
    if (isSecretSettingKey(key, declaredSecrets)) continue
    if (isRecord(value)) {
      const hadKeys = Object.keys(value).length > 0
      const res = stripSecretsRecursive(value, declaredSecrets)
      if (res.strippedAny && hadKeys && isRecord(res.value) && Object.keys(res.value).length === 0) {
        continue
      }
      out[key] = res.value
    } else {
      const res = stripSecretsRecursive(value, declaredSecrets)
      out[key] = res.value
    }
  }
  if (sanitizedSettings) {
    out.providerSettings = sanitizedSettings
  }
  return out
}

export function resolveProviderFromCalculatorKey(
  calculatorKey: string | null | undefined,
): { kind: SalesProviderKind; providerKey: string } | null {
  if (typeof calculatorKey !== 'string') return null
  if (calculatorKey.startsWith(PAYMENT_PROVIDER_PREFIX)) {
    const providerKey = calculatorKey.slice(PAYMENT_PROVIDER_PREFIX.length).trim()
    return providerKey ? { kind: 'payment', providerKey } : null
  }
  if (calculatorKey.startsWith(SHIPPING_PROVIDER_PREFIX)) {
    const providerKey = calculatorKey.slice(SHIPPING_PROVIDER_PREFIX.length).trim()
    return providerKey ? { kind: 'shipping', providerKey } : null
  }
  return null
}

export function sanitizeProviderAdjustmentMetadata(
  calculatorKey: string | null | undefined,
  metadata: unknown,
): Record<string, unknown> | null {
  if (!isRecord(metadata)) return null
  const resolved = resolveProviderFromCalculatorKey(calculatorKey)
  if (!resolved) return { ...metadata }
  const declaredSecrets = getDeclaredSecretSettingKeys(resolved.kind, resolved.providerKey)
  const hadKeys = Object.keys(metadata).length > 0
  const { value, strippedAny } = stripSecretsRecursive(metadata, declaredSecrets)
  if (!isRecord(value)) return null
  if (strippedAny && hadKeys && Object.keys(value).length === 0) return null
  return value
}

export function sanitizeMethodCommandInput(
  kind: SalesProviderKind,
  input: unknown,
  fallbackProviderKey?: string | null,
): unknown {
  if (!isRecord(input)) return input
  const providerKey =
    typeof input.providerKey === 'string' && input.providerKey.trim().length > 0
      ? input.providerKey.trim()
      : (fallbackProviderKey ?? null)
  const next: Record<string, unknown> = { ...input }
  if ('providerSettings' in next && next.providerSettings !== undefined) {
    next.providerSettings =
      next.providerSettings === null
        ? null
        : sanitizeProviderSettings(kind, providerKey, next.providerSettings)
  }
  if ('metadata' in next && next.metadata !== undefined) {
    next.metadata =
      next.metadata === null
        ? null
        : sanitizeMethodMetadata(kind, providerKey, next.metadata)
  }
  return next
}

export function sanitizeDocumentCommandInput(input: unknown): unknown {
  if (!isRecord(input)) return input
  const next: Record<string, unknown> = { ...input }
  if ('paymentMethodSnapshot' in next && next.paymentMethodSnapshot !== undefined) {
    next.paymentMethodSnapshot =
      next.paymentMethodSnapshot === null
        ? null
        : sanitizeMethodSnapshot('payment', next.paymentMethodSnapshot)
  }
  if ('shippingMethodSnapshot' in next && next.shippingMethodSnapshot !== undefined) {
    next.shippingMethodSnapshot =
      next.shippingMethodSnapshot === null
        ? null
        : sanitizeMethodSnapshot('shipping', next.shippingMethodSnapshot)
  }
  if (Array.isArray(next.adjustments)) {
    next.adjustments = next.adjustments.map((adj) => {
      if (!isRecord(adj)) return adj
      const calculatorKey =
        typeof adj.calculatorKey === 'string'
          ? adj.calculatorKey
          : typeof adj.calculator_key === 'string'
            ? adj.calculator_key
            : null
      if (!calculatorKey || !resolveProviderFromCalculatorKey(calculatorKey)) return adj
      return {
        ...adj,
        metadata: sanitizeProviderAdjustmentMetadata(calculatorKey, adj.metadata),
      }
    })
  }
  if (isRecord(next.body)) {
    const bodyCalcKey =
      typeof next.body.calculatorKey === 'string'
        ? next.body.calculatorKey
        : typeof next.body.calculator_key === 'string'
          ? next.body.calculator_key
          : null
    if (bodyCalcKey && resolveProviderFromCalculatorKey(bodyCalcKey) && 'metadata' in next.body) {
      next.body = {
        ...next.body,
        metadata: sanitizeProviderAdjustmentMetadata(bodyCalcKey, next.body.metadata),
      }
    }
  }
  return next
}

function sanitizeAuditChangeEntry(
  value: unknown,
  sanitizeBranch: (branch: unknown) => unknown,
): unknown {
  if (!isRecord(value)) return sanitizeBranch(value)
  if ('from' in value || 'to' in value) {
    return {
      ...value,
      ...('from' in value ? { from: sanitizeBranch(value.from) } : {}),
      ...('to' in value ? { to: sanitizeBranch(value.to) } : {}),
    }
  }
  return sanitizeBranch(value)
}

function isDottedSecretChangeKey(
  path: string,
  declaredSecrets: ReadonlySet<string>,
): boolean {
  const segments = path.split('.').filter(Boolean)
  if (segments.length === 0) return false
  // Any path descending into method snapshot metadata or secret setting keys is stripped.
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (
      (seg === 'paymentMethodSnapshot' ||
        seg === 'payment_method_snapshot' ||
        seg === 'shippingMethodSnapshot' ||
        seg === 'shipping_method_snapshot') &&
      segments[i + 1] === 'metadata'
    ) {
      return true
    }
    if (isSecretSettingKey(seg, declaredSecrets)) {
      return true
    }
  }
  return false
}

function extractProviderKeysFromRecord(record: unknown): string[] {
  if (!isRecord(record)) return []
  const keys: string[] = []
  for (const field of [record.providerKey, record.provider_key]) {
    if (typeof field === 'string' && field.trim().length > 0) {
      keys.push(field.trim())
    } else if (isRecord(field)) {
      if (typeof field.from === 'string' && field.from.trim().length > 0) keys.push(field.from.trim())
      if (typeof field.to === 'string' && field.to.trim().length > 0) keys.push(field.to.trim())
    }
  }
  return keys
}

export function sanitizeSalesAuditPayload(
  resourceKind: string | null | undefined,
  payload: unknown,
  options?: { isChanges?: boolean; providerKeys?: ReadonlyArray<string | null | undefined> },
): unknown {
  if (!resourceKind || !SALES_AUDIT_RESOURCE_KINDS.has(resourceKind)) return payload
  if (!isRecord(payload)) return payload

  const isMethodKind =
    resourceKind === 'sales.payment-method' || resourceKind === 'sales.shipping-method'
  const methodKind: SalesProviderKind | null =
    resourceKind === 'sales.payment-method'
      ? 'payment'
      : resourceKind === 'sales.shipping-method'
        ? 'shipping'
        : null

  const candidateProviderKeys: string[] = [
    ...extractProviderKeysFromRecord(payload),
    ...(options?.providerKeys ?? []).filter((key): key is string => typeof key === 'string' && key.trim().length > 0),
  ]
  const primaryProviderKey = candidateProviderKeys[0] ?? null
  const declaredSecrets = methodKind
    ? collectDeclaredSecretSettingKeys(methodKind, candidateProviderKeys)
    : new Set<string>()

  if (options?.isChanges) {
    const next: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(payload)) {
      if (isDottedSecretChangeKey(key, declaredSecrets)) continue
      if (isMethodKind && methodKind) {
        if (
          key === 'providerSettings' ||
          key === 'provider_settings' ||
          key.endsWith('.providerSettings') ||
          key.endsWith('.provider_settings')
        ) {
          next[key] = sanitizeAuditChangeEntry(entry, (branch) =>
            sanitizeProviderSettingsWithDeclared(declaredSecrets, branch),
          )
          continue
        }
        if (key === 'metadata') {
          next[key] = sanitizeAuditChangeEntry(entry, (branch) =>
            sanitizeMethodMetadataWithDeclared(declaredSecrets, branch),
          )
          continue
        }
      }
      if (
        key === 'paymentMethodSnapshot' ||
        key === 'payment_method_snapshot' ||
        key.endsWith('.paymentMethodSnapshot') ||
        key.endsWith('.payment_method_snapshot')
      ) {
        next[key] = sanitizeAuditChangeEntry(entry, (branch) =>
          sanitizeMethodSnapshot('payment', branch),
        )
        continue
      }
      if (
        key === 'shippingMethodSnapshot' ||
        key === 'shipping_method_snapshot' ||
        key.endsWith('.shippingMethodSnapshot') ||
        key.endsWith('.shipping_method_snapshot')
      ) {
        next[key] = sanitizeAuditChangeEntry(entry, (branch) =>
          sanitizeMethodSnapshot('shipping', branch),
        )
        continue
      }
      if (key === 'adjustments') {
        next[key] = sanitizeAuditChangeEntry(entry, (branch) => {
          if (!Array.isArray(branch)) return branch
          return branch.map((adj) => {
            if (!isRecord(adj)) return adj
            const calculatorKey =
              typeof adj.calculatorKey === 'string'
                ? adj.calculatorKey
                : typeof adj.calculator_key === 'string'
                  ? adj.calculator_key
                  : null
            if (!calculatorKey || !resolveProviderFromCalculatorKey(calculatorKey)) return adj
            return {
              ...adj,
              metadata: sanitizeProviderAdjustmentMetadata(calculatorKey, adj.metadata),
            }
          })
        })
        continue
      }
      next[key] = entry
    }
    return next
  }

  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (isMethodKind && methodKind) {
      if (key === 'providerSettings' || key === 'provider_settings') {
        next[key] = sanitizeProviderSettingsWithDeclared(declaredSecrets, value)
        continue
      }
      if (key === 'metadata') {
        next[key] = sanitizeMethodMetadataWithDeclared(declaredSecrets, value)
        continue
      }
      if (key === 'undo' && isRecord(value)) {
        const nextUndo: Record<string, unknown> = {}
        for (const [uKey, uVal] of Object.entries(value)) {
          nextUndo[uKey] = sanitizeSalesAuditPayload(resourceKind, uVal, { providerKeys: candidateProviderKeys })
        }
        next[key] = nextUndo
        continue
      }
      if ((key === 'before' || key === 'after') && isRecord(value)) {
        next[key] = sanitizeSalesAuditPayload(resourceKind, value, { providerKeys: candidateProviderKeys })
        continue
      }
      if (key === '__redoInput') {
        const sanitizedRedo = sanitizeMethodCommandInput(methodKind, value, primaryProviderKey)
        if (isRecord(sanitizedRedo) && declaredSecrets.size > 0) {
          if ('providerSettings' in sanitizedRedo && sanitizedRedo.providerSettings !== undefined && sanitizedRedo.providerSettings !== null) {
            sanitizedRedo.providerSettings = sanitizeProviderSettingsWithDeclared(declaredSecrets, sanitizedRedo.providerSettings)
          }
          if ('metadata' in sanitizedRedo && sanitizedRedo.metadata !== undefined && sanitizedRedo.metadata !== null) {
            sanitizedRedo.metadata = sanitizeMethodMetadataWithDeclared(declaredSecrets, sanitizedRedo.metadata)
          }
        }
        next[key] = sanitizedRedo
        continue
      }
      if (isSecretSettingKey(key, declaredSecrets)) continue
      next[key] = value
      continue
    }

    // sales.order / sales.quote (including OrderGraphSnapshot / QuoteGraphSnapshot / undo / __redoInput)
    if (key === 'paymentMethodSnapshot' || key === 'payment_method_snapshot') {
      next[key] = sanitizeMethodSnapshot('payment', value)
      continue
    }
    if (key === 'shippingMethodSnapshot' || key === 'shipping_method_snapshot') {
      next[key] = sanitizeMethodSnapshot('shipping', value)
      continue
    }
    if (key === 'adjustments' && Array.isArray(value)) {
      next[key] = value.map((adj) => {
        if (!isRecord(adj)) return adj
        const calculatorKey =
          typeof adj.calculatorKey === 'string'
            ? adj.calculatorKey
            : typeof adj.calculator_key === 'string'
              ? adj.calculator_key
              : null
        if (!calculatorKey || !resolveProviderFromCalculatorKey(calculatorKey)) return adj
        return {
          ...adj,
          metadata: sanitizeProviderAdjustmentMetadata(calculatorKey, adj.metadata),
        }
      })
      continue
    }
    if ((key === 'order' || key === 'quote' || key === 'before' || key === 'after') && isRecord(value)) {
      next[key] = sanitizeSalesAuditPayload(resourceKind, value)
      continue
    }
    if (key === 'undo' && isRecord(value)) {
      const nextUndo: Record<string, unknown> = {}
      for (const [uKey, uVal] of Object.entries(value)) {
        nextUndo[uKey] = sanitizeSalesAuditPayload(resourceKind, uVal)
      }
      next[key] = nextUndo
      continue
    }
    if (key === '__redoInput') {
      next[key] = sanitizeDocumentCommandInput(value)
      continue
    }
    next[key] = value
  }
  return next
}

function resolveAuditEntryProviderKeys(entry: ActionLog): string[] {
  const keys = new Set<string>()
  for (const candidate of [entry.snapshotAfter, entry.snapshotBefore, entry.changesJson]) {
    for (const key of extractProviderKeysFromRecord(candidate)) {
      keys.add(key)
    }
  }
  return [...keys]
}

/**
 * Sales-registered action log redactor that enforces provider-declared `type: 'secret'`
 * keys (including custom third-party providers whose field names are non-standard) on
 * top of `audit_logs`'s built-in structural redaction.
 */
export const salesProviderSecretActionLogRedactor: ActionLogRedactor = {
  async redact(entries) {
    return entries.map((entry) => {
      if (!entry.resourceKind || !SALES_AUDIT_RESOURCE_KINDS.has(entry.resourceKind)) {
        return entry
      }
      const providerKeys = resolveAuditEntryProviderKeys(entry)
      const sanitizeBranch = (branch: unknown, isChanges = false) => {
        if (!isRecord(branch)) return branch
        return sanitizeSalesAuditPayload(entry.resourceKind, branch, {
          isChanges,
          providerKeys,
        })
      }
      return {
        ...entry,
        snapshotBefore: sanitizeBranch(entry.snapshotBefore) as ActionLog['snapshotBefore'],
        snapshotAfter: sanitizeBranch(entry.snapshotAfter) as ActionLog['snapshotAfter'],
        changesJson: sanitizeBranch(entry.changesJson, true) as ActionLog['changesJson'],
        ...('commandPayload' in entry
          ? { commandPayload: sanitizeBranch(entry.commandPayload) as ActionLog['commandPayload'] }
          : {}),
      }
    })
  },
}
