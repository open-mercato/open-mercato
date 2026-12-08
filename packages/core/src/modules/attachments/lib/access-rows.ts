import type { AwilixContainer } from 'awilix'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AttachmentPartition } from '../data/entities'
import { attachmentAccessRequirementsSchema } from '../data/validators'
import {
  collectAttachmentAccessTargets,
  getAttachmentAccessRegistry,
  matchesAttachmentAccessResolver,
  matchesAttachmentAccessSelector,
  matchesAttachmentAccessTargets,
} from './access-registry'
import { createAttachmentAccessContext, evaluateAttachmentAccess, type AttachmentAccessContext } from './access-runner'
import type { AttachmentAccessAction, AttachmentAccessPartition, AttachmentAccessRecord } from './access-types'
import { mergeAttachmentMetadata, readAttachmentMetadata } from './metadata'
import { indexAttachmentPartitions } from './partitionScope'

/**
 * Find options for rows a caller evaluates and then moves. Run the load, the evaluation
 * and the write in one transaction, as the transfer route does, so a concurrent move
 * cannot change the row between the owner check and the write.
 */
export const ATTACHMENT_ROW_WRITE_LOCK = {
  orderBy: { id: 'asc' },
  lockMode: LockMode.PESSIMISTIC_WRITE,
  refresh: true,
} as const

export type AttachmentAccessPrincipal = {
  tenantId: string | null
  organizationId: string | null
  /** A user id, or an authenticated `api_key:<id>` subject. */
  userId?: string | null
  apiKeyId?: string | null
  /** The user a session-bound key acts for, set only after `resolveVerifiedSessionKeyUserId` verified it. */
  apiKeyUserId?: string | null
  isSuperAdmin?: boolean
}

const API_KEY_SUBJECT_PREFIX = 'api_key:'

export type AttachmentAccessDestination = {
  entityId: string
  recordId: string
  /** Rewrites assignments that point at the row's current owner to the destination, as the transfer route does. */
  moveAssignments?: boolean
}

export type EvaluateAttachmentRowAccessInput<Row extends AttachmentAccessRecord> = {
  /** Required to evaluate a principal; without it, protected rows are denied. */
  container?: AwilixContainer
  /** Defaults to the container's `em`. */
  em?: EntityManager
  auth: AuthContext | undefined
  rows: readonly Row[]
  action: AttachmentAccessAction
  destination?: AttachmentAccessDestination
  context?: AttachmentAccessContext
}

export type EvaluateAttachmentRowAccessResult<Row extends AttachmentAccessRecord> = {
  allowed: Row[]
  denied: Row[]
}

/**
 * Builds the principal `evaluateAttachmentAccess` must evaluate, in the same shape
 * API-key authentication produces. Key-authenticated calls are evaluated as the key
 * (`api_key:<id>`), never as the user who created it, because the runner recomputes
 * features from `auth.sub`. `userId` may already be an authenticated `api_key:<id>`
 * subject; it is then used as the key id. A session-bound key is evaluated together with
 * its verified `apiKeyUserId`, as API-key authentication does, so its user keeps their own
 * ownership and shares. Any other key is evaluated without a backing user: access that only
 * its creator's ownership or shares grant is refused.
 */
export function buildAttachmentAccessAuth(principal: AttachmentAccessPrincipal): NonNullable<AuthContext> | null {
  const scope = {
    tenantId: principal.tenantId,
    orgId: principal.organizationId,
    ...(principal.isSuperAdmin ? { isSuperAdmin: true } : {}),
  }
  const subjectIsKey = typeof principal.userId === 'string' && principal.userId.startsWith(API_KEY_SUBJECT_PREFIX)
  const keyId = principal.apiKeyId || (subjectIsKey ? principal.userId!.slice(API_KEY_SUBJECT_PREFIX.length) : null)
  const userId = principal.userId && !subjectIsKey ? principal.userId : null
  if (keyId) {
    return {
      sub: `${API_KEY_SUBJECT_PREFIX}${keyId}`,
      isApiKey: true,
      keyId,
      ...(principal.apiKeyUserId ? { userId: principal.apiKeyUserId } : {}),
      ...scope,
    }
  }
  if (userId) return { sub: userId, userId, ...scope }
  return null
}

/**
 * Mirrors the protection detection of `evaluateAttachmentAccess`; the parity test in
 * `__tests__/access-rows.test.ts` keeps the two in agreement.
 */
export function requiresAttachmentOwnerAccess(
  row: AttachmentAccessRecord,
  partition: AttachmentAccessPartition,
  action: AttachmentAccessAction,
): boolean {
  const registry = getAttachmentAccessRegistry()
  if (registry.invalid) return true
  const parsed = attachmentAccessRequirementsSchema.safeParse(partition.accessResolverRequirements ?? [])
  if (!parsed.success) return true
  const targets = collectAttachmentAccessTargets(row)
  const requirements = [
    ...parsed.data,
    ...registry.protectedTargets.filter((target) => matchesAttachmentAccessSelector(target.targetPartition, partition.code)),
  ].filter((requirement) => matchesAttachmentAccessTargets(requirement.targetEntity, targets))
  if (requirements.length > 0) return true
  return registry.resolvers.some((resolver) => matchesAttachmentAccessResolver(resolver, partition.code, targets, action))
}

export function moveAttachmentOwnerAssignments(
  row: AttachmentAccessRecord,
  destination: Pick<AttachmentAccessDestination, 'entityId' | 'recordId'>,
) {
  const assignments = readAttachmentMetadata(row.storageMetadata).assignments?.map((assignment) => (
    assignment.type === row.entityId && assignment.id === row.recordId
      ? { ...assignment, type: destination.entityId, id: destination.recordId }
      : assignment
  )) ?? []
  return mergeAttachmentMetadata(row.storageMetadata, { assignments })
}

async function isAllowed<Row extends AttachmentAccessRecord>(
  row: Row,
  partition: AttachmentAccessPartition | undefined,
  input: EvaluateAttachmentRowAccessInput<Row>,
  resolveContext: () => AttachmentAccessContext | null,
): Promise<boolean> {
  const policyPartition: AttachmentAccessPartition = partition ?? { code: row.partitionCode, isPublic: false }
  const candidates: AttachmentAccessRecord[] = [row]
  if (input.destination) {
    const { entityId, recordId, moveAssignments } = input.destination
    const storageMetadata = moveAssignments ? moveAttachmentOwnerAssignments(row, { entityId, recordId }) : row.storageMetadata
    candidates.push({ ...row, entityId, recordId, storageMetadata })
  }
  for (const candidate of candidates) {
    if (!requiresAttachmentOwnerAccess(candidate, policyPartition, input.action)) continue
    const context = input.auth ? resolveContext() : null
    if (!partition || !input.auth || !context) return false
    const result = await evaluateAttachmentAccess({
      auth: input.auth, attachment: candidate, partition, action: input.action, context, em: input.em,
    })
    if (!result.ok) return false
  }
  return true
}

/**
 * Applies owner access policies to attachment rows that a caller loaded directly
 * (outside the attachments routes). Rows whose owner declares no policy keep the
 * caller's existing behavior; protected rows must pass `evaluateAttachmentAccess`
 * for the given principal, and, for a `reassign` with a destination, the row as it
 * would look after the move must pass too. A missing principal or partition row
 * denies protected rows; unprotected rows are never denied for those reasons.
 */
export async function evaluateAttachmentRowAccess<Row extends AttachmentAccessRecord>(
  input: EvaluateAttachmentRowAccessInput<Row>,
): Promise<EvaluateAttachmentRowAccessResult<Row>> {
  if (input.rows.length === 0) return { allowed: [], denied: [] }
  const em = input.em ?? input.container?.resolve<EntityManager>('em')
  if (!em) throw new Error('[internal] evaluateAttachmentRowAccess requires an EntityManager or a container')
  const codes = [...new Set(input.rows.map((row) => row.partitionCode))]
  const tenantIds = [...new Set(input.rows.flatMap((row) => row.tenantId ? [row.tenantId] : []))]
  const partitions = await findWithDecryption(em, AttachmentPartition, {
    code: { $in: codes },
    $or: [{ tenantId: null, organizationId: null }, { tenantId: { $in: tenantIds } }],
  })
  const resolvePartition = indexAttachmentPartitions(partitions)
  let context: AttachmentAccessContext | null = input.context ?? null
  const resolveContext = () => {
    if (!context && input.container) context = createAttachmentAccessContext(input.container)
    return context
  }
  const allowed: Row[] = []
  const denied: Row[] = []
  for (const row of input.rows) {
    if (await isAllowed(row, resolvePartition(row.partitionCode, row), input, resolveContext)) allowed.push(row)
    else denied.push(row)
  }
  return { allowed, denied }
}
