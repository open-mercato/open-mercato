import { AsyncLocalStorage } from 'node:async_hooks'
import { currentDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

/**
 * Observability-only tenant attribution for queued jobs.
 *
 * The tenant a job was enqueued for rides on the reserved `metadata._tenant`
 * key (a lowercase UUID), next to `metadata._trace`. Consumers such as
 * per-tenant job health aggregate on it without knowing each producer's
 * payload shape.
 *
 * It is NOT an identity: the value is plaintext, forgeable by anyone who can
 * write to the broker, and MUST NEVER drive authorization, tenant scoping or the
 * worker's database context — that is `metadata.tenantId` / the payload tenant,
 * resolved by `resolveDeclaredDatabaseJobContext`. It is never a metric label.
 *
 * Resolution at enqueue, first match wins:
 * 1. the payload's own tenant (`tenantId`, `scope.tenantId`, `options.tenantId`,
 *    or `payload.tenantId` for event envelopes);
 *    disagreeing, `null` or non-UUID values mean "no attribution";
 * 2. the ambient database execution context (Enterprise RLS installs) — a tenant
 *    context attributes, any other context (maintenance, identity) means none;
 * 3. the tenant of the job currently being dispatched, so chained jobs inherit it;
 * 4. otherwise the key is omitted.
 */
const TENANT_META_KEY = '_tenant'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAYLOAD_SCOPE_KEYS = ['scope', 'options'] as const
const EVENT_PAYLOAD_KEY = 'payload'

type PayloadTenant =
  | { status: 'absent' }
  | { status: 'resolved'; tenantId: string }
  | { status: 'unattributed' }

const jobTenantStorageKey = Symbol.for('@open-mercato/queue-provider-kit/job-tenant')
const globals = globalThis as typeof globalThis & {
  [jobTenantStorageKey]?: AsyncLocalStorage<string | null>
}
const jobTenantStorage = (globals[jobTenantStorageKey] ??= new AsyncLocalStorage<string | null>())

function normalizeTenantId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) return undefined
  return value.toLowerCase()
}

function readCandidate(source: unknown): unknown {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined
  if (!Object.prototype.hasOwnProperty.call(source, 'tenantId')) return undefined
  return (source as Record<string, unknown>).tenantId
}

function resolvePayloadTenant(payload: unknown): PayloadTenant {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 'absent' }
  const record = payload as Record<string, unknown>
  const scopes = typeof record.event === 'string' ? [...PAYLOAD_SCOPE_KEYS, EVENT_PAYLOAD_KEY] : PAYLOAD_SCOPE_KEYS
  const candidates = [readCandidate(record), ...scopes.map((key) => readCandidate(record[key]))]
    .filter((candidate) => candidate !== undefined)
  if (candidates.length === 0) return { status: 'absent' }
  const normalized = new Set<string>()
  for (const candidate of candidates) {
    const tenantId = normalizeTenantId(candidate)
    if (!tenantId) return { status: 'unattributed' }
    normalized.add(tenantId)
  }
  if (normalized.size !== 1) return { status: 'unattributed' }
  return { status: 'resolved', tenantId: [...normalized][0] }
}

function resolveAmbientTenant(): string | undefined {
  const context = currentDatabaseExecutionContext()
  if (context) return context.kind === 'tenant' ? normalizeTenantId(context.tenantId) : undefined
  return jobTenantStorage.getStore() ?? undefined
}

/**
 * Attach the attributed tenant to a job's metadata at enqueue. Returns
 * `metadata` unchanged when no tenant can be attributed. Never throws: a
 * failure here must not block the enqueue.
 */
export function attachTenantMetadata(
  metadata: Record<string, unknown> | undefined,
  payload: unknown,
): Record<string, unknown> | undefined {
  try {
    const declared = resolvePayloadTenant(payload)
    if (declared.status === 'unattributed') return metadata
    const tenantId = declared.status === 'resolved' ? declared.tenantId : resolveAmbientTenant()
    if (!tenantId) return metadata
    return { ...(metadata ?? {}), [TENANT_META_KEY]: tenantId }
  } catch {
    return metadata
  }
}

/**
 * Read the attributed tenant from a job's metadata, or `undefined` when the job
 * carries none or a malformed value. Observability use only.
 */
export function readJobTenant(metadata: Record<string, unknown> | undefined): string | undefined {
  return normalizeTenantId(metadata?.[TENANT_META_KEY])
}

/**
 * Run a job handler with its attributed tenant as the ambient job tenant, so
 * jobs it enqueues without a payload tenant inherit the attribution. A job
 * without attribution clears any outer value rather than leaking it.
 */
export function runWithJobTenant<T>(
  metadata: Record<string, unknown> | undefined,
  fn: () => T,
): T {
  return jobTenantStorage.run(readJobTenant(metadata) ?? null, fn)
}
