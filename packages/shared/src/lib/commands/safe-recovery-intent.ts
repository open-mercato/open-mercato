import { normalizeIsoToken } from '../crud/optimistic-lock'
import { canonicalizeSafeIntent, SafeCommandPreconditionError } from './safe-recovery-contract'
import type { SafeRecoveryInvocation } from './safe-recovery'

const hookRegistryKey = Symbol.for('openMercato.command-recovery-intent-hooks/v1')
const hookRegistry = globalThis as typeof globalThis & { [hookRegistryKey]?: WeakMap<object, string> }
const hooks = hookRegistry[hookRegistryKey] ??= new WeakMap<object, string>()
const knownContext = new Set(['container', 'auth', 'organizationScope', 'selectedOrganizationId', 'organizationIds', 'tenantId', 'request', 'syncOrigin', 'bulkImport', 'systemActor', 'transactionalEm', 'beforeTransactionalWrite', 'crudFormSectionDeleteMode', 'crudFormSectionTargetVersionRequired', 'transactionLifetime', 'replayTransactionGuard', 'runAs', 'auditCorrelation', 'operationId'])
const transportHeaders = new Set(['authorization', 'cookie', 'host', 'connection', 'content-length', 'user-agent', 'traceparent', 'tracestate'])
const boundHeaders = new Set(['accept', 'accept-language', 'content-type', 'x-om-ext-optimistic-lock-expected-updated-at'])

export function bindSafeRecoveryHook<T extends object>(hook: T, descriptor: { id: string; version: string; parameters: unknown }): T {
  if (typeof hook !== 'function' || !descriptor.id || !descriptor.version) throw new SafeCommandPreconditionError('unsupported_contract')
  const canonical = canonicalizeSafeIntent(descriptor)
  const existing = hooks.get(hook)
  if (existing && existing !== canonical) throw new SafeCommandPreconditionError('unsupported_contract')
  hooks.set(hook, canonical)
  return hook
}

export function buildSafeRecoveryIntent(invocation: SafeRecoveryInvocation, normalized: unknown): unknown {
  const ctx = invocation.ctx
  if (Object.keys(ctx).some((key) => !knownContext.has(key))) throw new SafeCommandPreconditionError('unsupported_contract')
  const hookIdentity = (hook: object | undefined) => {
    if (!hook) return null
    const descriptor = hooks.get(hook)
    if (!descriptor) throw new SafeCommandPreconditionError('unsupported_contract')
    return descriptor
  }
  const headers: Array<[string, string]> = []
  ctx.request?.headers.forEach((value, name) => {
    if (transportHeaders.has(name)) return
    if (!boundHeaders.has(name)) throw new SafeCommandPreconditionError('unsupported_contract')
    const normalized = name === 'x-om-ext-optimistic-lock-expected-updated-at' ? normalizeIsoToken(value) : value
    if (normalized === null) throw new SafeCommandPreconditionError('unsupported_contract')
    headers.push([name, normalized])
  })
  headers.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  const intent = {
    normalized,
    request: ctx.request ? { method: ctx.request.method, url: ctx.request.url, headers } : null,
    context: {
      syncOrigin: ctx.syncOrigin ?? null, bulkImport: ctx.bulkImport ?? null,
      systemActor: ctx.systemActor ?? false, deleteMode: ctx.crudFormSectionDeleteMode ?? null,
      targetVersionRequired: ctx.crudFormSectionTargetVersionRequired ?? false,
      auditCorrelation: ctx.auditCorrelation ?? null,
      beforeTransactionalWrite: hookIdentity(ctx.beforeTransactionalWrite),
      replayTransactionGuard: hookIdentity(ctx.replayTransactionGuard),
    },
  }
  canonicalizeSafeIntent(intent)
  return intent
}
