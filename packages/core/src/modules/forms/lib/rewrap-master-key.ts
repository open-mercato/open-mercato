import { timingSafeEqual } from 'node:crypto'
import { LockMode, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { FormsEncryptionKey } from '../data/entities'
import {
  DevDeterministicKmsAdapter,
  EnvMasterKeyKmsAdapter,
  FORMS_DEK_LENGTH,
  FormsEncryptionError,
  ensureWrappedDekBuffer,
  resolveKmsAdapter,
  type KmsAdapter,
} from '../services/encryption-service'

export const FORMS_ENCRYPTION_MASTER_KEY_ENV = 'FORMS_ENCRYPTION_MASTER_KEY'
export const FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV = 'FORMS_ENCRYPTION_OLD_MASTER_KEY'

const MAX_KEY_VERSION = 0xffff
const uuidSchema = z.string().uuid()

export type UnreadableFormsEncryptionKey = {
  id: string
  organizationId: string
  keyVersion: number
}

export type RewrapFormsMasterKeysOptions = {
  organizationId?: string | null
  keyVersion?: number | null
  dryRun?: boolean
  beforeWrite?: () => Promise<void>
}

export type RewrapFormsMasterKeysResult = {
  dryRun: boolean
  scanned: number
  rewrapped: number
  alreadyCurrent: number
  unreadable: UnreadableFormsEncryptionKey[]
}

export type RewrapKmsAdapters = {
  currentKms: KmsAdapter
  oldKms: KmsAdapter
}

export class FormsRewrapUnreadableKeysError extends FormsEncryptionError {
  readonly result: RewrapFormsMasterKeysResult

  constructor(result: RewrapFormsMasterKeysResult) {
    super(
      'REWRAP_UNREADABLE_KEYS',
      `Cannot rewrap forms encryption keys: ${result.unreadable.length} row(s) could not be unwrapped under either ${FORMS_ENCRYPTION_MASTER_KEY_ENV} or ${FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV}. No rows were modified.`,
    )
    this.name = 'FormsRewrapUnreadableKeysError'
    this.result = result
  }
}

function parseEnvMasterKeyAdapter(
  encoded: string | undefined,
  envName: string,
  missingCode: string,
): EnvMasterKeyKmsAdapter {
  if (!encoded || encoded.trim().length === 0) {
    throw new FormsEncryptionError(
      missingCode,
      `${envName} is required and must be a base64- or hex-encoded 32-byte key.`,
    )
  }
  try {
    return EnvMasterKeyKmsAdapter.fromEncoded(encoded, envName)
  } catch (error) {
    const code = error instanceof FormsEncryptionError ? error.code : 'MASTER_KEY_INVALID'
    // Never echo key material, decoded length, or digests in error messages.
    throw new FormsEncryptionError(
      code,
      `${envName} must be a valid base64- or hex-encoded 32-byte key.`,
    )
  }
}

/**
 * Resolves the current (target) and previous (old) KMS adapters for rewrapping
 * `forms_encryption_key` rows.
 *
 * Reuses `resolveKmsAdapter` for the current target so operator-registered
 * cloud-KMS factories and `FORMS_ENCRYPTION_MASTER_KEY` behave identically to
 * runtime, while refusing to rewrap into the dev-only deterministic adapter or
 * into the same master key.
 */
export function resolveRewrapKmsAdapters(env: NodeJS.ProcessEnv = process.env): RewrapKmsAdapters {
  const oldKms = parseEnvMasterKeyAdapter(
    env[FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV],
    FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV,
    'OLD_MASTER_KEY_MISSING',
  )

  let currentKms: KmsAdapter
  try {
    currentKms = resolveKmsAdapter(env)
  } catch (error) {
    if (error instanceof FormsEncryptionError) {
      if (error.code === 'MASTER_KEY_INVALID' || error.code === 'MASTER_KEY_INVALID_LENGTH') {
        throw new FormsEncryptionError(
          error.code,
          `${FORMS_ENCRYPTION_MASTER_KEY_ENV} must be a valid base64- or hex-encoded 32-byte key.`,
        )
      }
      if (error.code === 'KMS_KEY_ID_MISSING' || error.code === 'INSECURE_KMS_IN_PRODUCTION') {
        throw new FormsEncryptionError(
          'MASTER_KEY_REQUIRED',
          `${FORMS_ENCRYPTION_MASTER_KEY_ENV} is required (or register a cloud KMS adapter) before rewrapping forms encryption keys.`,
        )
      }
      throw error
    }
    throw error
  }

  if (currentKms instanceof DevDeterministicKmsAdapter) {
    throw new FormsEncryptionError(
      'MASTER_KEY_REQUIRED',
      `${FORMS_ENCRYPTION_MASTER_KEY_ENV} is required (or register a cloud KMS adapter) before rewrapping forms encryption keys; refusing to rewrap into the dev deterministic adapter.`,
    )
  }

  if (
    currentKms instanceof EnvMasterKeyKmsAdapter
    && currentKms.hasSameMasterKey(oldKms)
  ) {
    throw new FormsEncryptionError(
      'MASTER_KEY_UNCHANGED',
      `${FORMS_ENCRYPTION_MASTER_KEY_ENV} and ${FORMS_ENCRYPTION_OLD_MASTER_KEY_ENV} resolve to the same master key. Set ${FORMS_ENCRYPTION_MASTER_KEY_ENV} to the new master key before rewrapping.`,
    )
  }

  return { currentKms, oldKms }
}

type PendingRewrapWrite = {
  id: string
  organizationId: string
  keyVersion: number
  originalWrapped: Buffer
  rewrapped: Buffer
}

type RewrapPlan = {
  alreadyCurrent: number
  wouldRewrapCount: number
  pendingWrites: PendingRewrapWrite[]
  unreadable: UnreadableFormsEncryptionKey[]
}

async function tryUnwrapValidDek(kms: KmsAdapter, wrapped: Buffer): Promise<Buffer | null> {
  try {
    const dek = await kms.unwrap(wrapped)
    if (!Buffer.isBuffer(dek) || dek.length !== FORMS_DEK_LENGTH) {
      if (Buffer.isBuffer(dek)) dek.fill(0)
      return null
    }
    return dek
  } catch {
    return null
  }
}

async function buildRewrapPlan(
  rows: readonly FormsEncryptionKey[],
  adapters: RewrapKmsAdapters,
  dryRun: boolean,
): Promise<RewrapPlan> {
  const { currentKms, oldKms } = adapters
  let alreadyCurrent = 0
  let wouldRewrapCount = 0
  const pendingWrites: PendingRewrapWrite[] = []
  const unreadable: UnreadableFormsEncryptionKey[] = []

  for (const row of rows) {
    let originalWrapped: Buffer
    try {
      originalWrapped = ensureWrappedDekBuffer(row.wrappedDek)
    } catch {
      unreadable.push({
        id: row.id,
        organizationId: row.organizationId,
        keyVersion: row.keyVersion,
      })
      continue
    }

    const currentDek = await tryUnwrapValidDek(currentKms, originalWrapped)
    if (currentDek) {
      currentDek.fill(0)
      alreadyCurrent += 1
      continue
    }

    const oldDek = await tryUnwrapValidDek(oldKms, originalWrapped)
    if (!oldDek) {
      unreadable.push({
        id: row.id,
        organizationId: row.organizationId,
        keyVersion: row.keyVersion,
      })
      continue
    }

    if (dryRun) {
      oldDek.fill(0)
      wouldRewrapCount += 1
      continue
    }

    let rewrapped: Buffer
    let verifiedDek: Buffer | null = null
    try {
      rewrapped = await currentKms.wrap(oldDek)
      verifiedDek = await tryUnwrapValidDek(currentKms, rewrapped)
      if (!verifiedDek || !timingSafeEqual(verifiedDek, oldDek)) {
        throw new FormsEncryptionError(
          'REWRAP_VERIFICATION_FAILED',
          `Rewrapped DEK round-trip verification failed for organization ${row.organizationId} version ${row.keyVersion}. No rows were modified.`,
        )
      }
    } finally {
      oldDek.fill(0)
      verifiedDek?.fill(0)
    }

    pendingWrites.push({
      id: row.id,
      organizationId: row.organizationId,
      keyVersion: row.keyVersion,
      originalWrapped: Buffer.from(originalWrapped),
      rewrapped,
    })
  }

  return {
    alreadyCurrent,
    wouldRewrapCount,
    pendingWrites,
    unreadable,
  }
}

function buildTargetWhere(options: RewrapFormsMasterKeysOptions): FilterQuery<FormsEncryptionKey> {
  const where: FilterQuery<FormsEncryptionKey> = {}
  if (options.organizationId !== undefined && options.organizationId !== null) {
    const parsedOrg = uuidSchema.safeParse(options.organizationId)
    if (!parsedOrg.success) {
      throw new FormsEncryptionError('INVALID_ORGANIZATION_ID', 'organizationId must be a valid UUID.')
    }
    where.organizationId = parsedOrg.data.toLowerCase()
  }
  if (options.keyVersion !== undefined && options.keyVersion !== null) {
    if (!Number.isInteger(options.keyVersion) || options.keyVersion < 1 || options.keyVersion > MAX_KEY_VERSION) {
      throw new FormsEncryptionError(
        'INVALID_KEY_VERSION',
        `keyVersion must be an integer between 1 and ${MAX_KEY_VERSION}.`,
      )
    }
    where.keyVersion = options.keyVersion
  }
  return where
}

/**
 * Rewraps `FormsEncryptionKey` rows from `oldKms` to `currentKms`.
 *
 * Guarantees:
 * - Processes both active and retired key versions matching the target scope.
 * - Idempotent: rows already decryptable under `currentKms` are left untouched.
 * - Dry-run performs read-only inspection and writes nothing.
 * - Atomic: validates, rewraps, and round-trip verifies every row before issuing
 *   any UPDATE inside a single transaction; any unreadable row or write conflict
 *   aborts with zero modifications.
 */
export async function rewrapFormsMasterKeys(
  em: EntityManager,
  adapters: RewrapKmsAdapters,
  options: RewrapFormsMasterKeysOptions = {},
): Promise<RewrapFormsMasterKeysResult> {
  const dryRun = options.dryRun === true
  const where = buildTargetWhere(options)
  const orderBy = { organizationId: 'asc', keyVersion: 'asc', id: 'asc' } as const

  if (dryRun) {
    const rows = await em.find(FormsEncryptionKey, where, { orderBy })
    const plan = await buildRewrapPlan(rows, adapters, true)
    const result: RewrapFormsMasterKeysResult = {
      dryRun: true,
      scanned: rows.length,
      rewrapped: plan.wouldRewrapCount,
      alreadyCurrent: plan.alreadyCurrent,
      unreadable: plan.unreadable,
    }
    if (result.unreadable.length > 0) {
      throw new FormsRewrapUnreadableKeysError(result)
    }
    return result
  }

  return em.transactional(async (tx) => {
    const rows = await tx.find(FormsEncryptionKey, where, {
      orderBy,
      lockMode: LockMode.PESSIMISTIC_WRITE,
    })
    const plan = await buildRewrapPlan(rows, adapters, false)
    const result: RewrapFormsMasterKeysResult = {
      dryRun: false,
      scanned: rows.length,
      rewrapped: plan.pendingWrites.length,
      alreadyCurrent: plan.alreadyCurrent,
      unreadable: plan.unreadable,
    }
    if (result.unreadable.length > 0) {
      throw new FormsRewrapUnreadableKeysError(result)
    }
    if (plan.pendingWrites.length === 0) {
      return result
    }
    if (options.beforeWrite) {
      await options.beforeWrite()
    }
    for (const item of plan.pendingWrites) {
      const updated = await tx.nativeUpdate(
        FormsEncryptionKey,
        {
          id: item.id,
          organizationId: item.organizationId,
          keyVersion: item.keyVersion,
          wrappedDek: item.originalWrapped,
        },
        {
          wrappedDek: item.rewrapped,
        },
      )
      if (updated !== 1) {
        throw new FormsEncryptionError(
          'REWRAP_CONFLICT',
          `Expected to update 1 forms encryption key row for organization ${item.organizationId} version ${item.keyVersion}, updated ${updated}. Transaction rolled back.`,
        )
      }
    }
    return result
  })
}
