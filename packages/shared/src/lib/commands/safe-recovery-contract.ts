import { CrudHttpError } from '../crud/errors'
import { z } from 'zod'

export const safeRecoveryProtocol = 'command-recovery/v1' as const

export const safeIdentityV1Schema = z.object({
  protocol: z.literal(safeRecoveryProtocol),
  namespaceId: z.string().uuid().transform((value) => value.toLowerCase()),
  operationId: z.string().uuid().transform((value) => value.toLowerCase()),
  issuanceId: z.string().uuid().transform((value) => value.toLowerCase()),
}).strict()

export type SafeIdentityV1 = z.infer<typeof safeIdentityV1Schema>

export const safeRecoveryReasonSchema = z.enum([
  'unsupported_host', 'unsupported_scope', 'unsupported_contract', 'unsupported_ambient',
  'unsupported_plan', 'protocol_unready', 'schema_unready', 'ledger_unavailable',
  'key_unavailable', 'historical_key_missing', 'retention_unconfigured', 'capacity_exhausted',
  'namespace_retiring', 'namespace_retired', 'identity_mismatch', 'migration_required',
  'legacy_history_ambiguous', 'issuance_invalid', 'proof_invalid', 'revision_conflict',
])

export type SafeRecoveryReason = z.infer<typeof safeRecoveryReasonSchema>

export const safeOutcomeV1Schema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('completed'), identity: safeIdentityV1Schema, attempt: z.number().int().positive(), result: z.unknown(), resultCodec: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('active'), identity: safeIdentityV1Schema, attempt: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('unknown'), identity: safeIdentityV1Schema, attempt: z.number().int().positive(), phase: z.enum(['domain', 'delivery']) }).strict(),
  z.object({ kind: z.literal('committed_tail'), identity: safeIdentityV1Schema, attempt: z.number().int().positive(), pending: z.boolean(), unknownDelivery: z.boolean() }).strict(),
  z.object({ kind: z.literal('rolled_back'), identity: safeIdentityV1Schema, attempt: z.number().int().positive(), proofId: z.string().min(1), expectedRevision: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('unverifiable'), identity: safeIdentityV1Schema, attempt: z.number().int().positive(), commit: z.enum(['proven', 'unknown']) }).strict(),
  z.object({ kind: z.literal('result_expired'), identity: safeIdentityV1Schema, attempt: z.number().int().positive() }).strict(),
])

export type SafeOutcomeV1 = z.infer<typeof safeOutcomeV1Schema>

const preconditionResponses = {
  unsupported_host: [409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  unsupported_scope: [409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  unsupported_contract: [409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  unsupported_ambient: [409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  unsupported_plan: [409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  protocol_unready: [503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  schema_unready: [503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  ledger_unavailable: [503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  key_unavailable: [503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  historical_key_missing: [503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  retention_unconfigured: [503, 'COMMAND_RECOVERY_RETENTION_UNCONFIGURED'],
  capacity_exhausted: [503, 'COMMAND_RECOVERY_CAPACITY_EXHAUSTED'],
  namespace_retiring: [409, 'COMMAND_NAMESPACE_RETIRING'],
  namespace_retired: [410, 'COMMAND_NAMESPACE_RETIRED'],
  identity_mismatch: [409, 'COMMAND_OPERATION_IDENTITY_CONFLICT'],
  migration_required: [409, 'COMMAND_RECOVERY_MIGRATION_REQUIRED'],
  legacy_history_ambiguous: [409, 'COMMAND_LEGACY_OUTCOME_UNKNOWN'],
  issuance_invalid: [409, 'COMMAND_OPERATION_ISSUANCE_INVALID'],
  proof_invalid: [409, 'COMMAND_OPERATION_RETRY_CONFLICT'],
  revision_conflict: [409, 'COMMAND_OPERATION_RETRY_CONFLICT'],
} as const satisfies Record<SafeRecoveryReason, readonly [number, string]>

export class SafeCommandPreconditionError extends CrudHttpError {
  readonly mutationStarted = false
  readonly code: string
  readonly status: number

  constructor(
    readonly reason: SafeRecoveryReason,
    readonly identity?: SafeIdentityV1,
  ) {
    const [status, code] = preconditionResponses[reason]
    super(status, { error: 'audit_logs.errors.recovery_refused', code, reason, operationId: identity?.operationId ?? null, recovery: { protocol: safeRecoveryProtocol, outcome: reason, action: 'inspect' } })
    this.message = `[internal] Safe command recovery refused: ${reason}`
    this.name = 'SafeCommandPreconditionError'
    this.status = status
    this.code = code
  }
}

export type SafeCanonicalValue = null | boolean | number | string | SafeCanonicalValue[] | { [key: string]: SafeCanonicalValue }

export function canonicalizeSafeIntent(value: unknown): string {
  const active = new Set<object>()
  const visit = (input: unknown, objectProperty = false): string | undefined => {
    if (input === undefined && objectProperty) return undefined
    if (input === null) return 'null'
    if (typeof input === 'string' || typeof input === 'boolean') return JSON.stringify(input)
    if (typeof input === 'number' && Number.isFinite(input)) return JSON.stringify(input)
    if (typeof input !== 'object' || active.has(input)) {
      throw new SafeCommandPreconditionError('unsupported_contract')
    }
    if (!Array.isArray(input) && Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) {
      throw new SafeCommandPreconditionError('unsupported_contract')
    }
    if (Object.getOwnPropertySymbols(input).length) throw new SafeCommandPreconditionError('unsupported_contract')
    active.add(input)
    try {
      if (Array.isArray(input)) {
        if (Object.getOwnPropertyNames(input).some((key) => key !== 'length' && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= input.length))) {
          throw new SafeCommandPreconditionError('unsupported_contract')
        }
        const parts: string[] = []
        for (let index = 0; index < input.length; index += 1) {
          if (!Object.hasOwn(input, index)) throw new SafeCommandPreconditionError('unsupported_contract')
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index))
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new SafeCommandPreconditionError('unsupported_contract')
          parts.push(visit(descriptor.value) as string)
        }
        return `[${parts.join(',')}]`
      }
      const record = input as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.getOwnPropertyNames(record).sort((leftKey, rightKey) => leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0)) {
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new SafeCommandPreconditionError('unsupported_contract')
        const encoded = visit(descriptor.value, true)
        if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`)
      }
      return `{${parts.join(',')}}`
    } finally {
      active.delete(input)
    }
  }
  const result = visit(value)
  if (result === undefined) throw new SafeCommandPreconditionError('unsupported_contract')
  return result
}
