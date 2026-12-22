import type { EntityManager } from '@mikro-orm/postgresql'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { hashForLookup, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '../../auth/data/entities'

const logger = createLogger('communication_channels').child({ component: 'system-user' })

/**
 * Sentinel UUID — used as a last-resort `senderUserId` for inbound channel
 * messages when no per-tenant system user is available. Matches the pattern
 * in `inbox_ops/lib/messagesIntegration.ts`.
 */
export const COMMUNICATION_CHANNELS_SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000'

/**
 * Configurable email pattern for per-tenant channel-bot users. Provisioned
 * server-side as a non-interactive `kind: 'service'` account (`passwordHash: null`,
 * `isConfirmed: false`) so inbound channel messages get a meaningful sender
 * display name without ever being claimable by a human user (#13873).
 *
 * Format: `system+communication_channels@<tenantId>.local`
 */
export function systemUserEmail(tenantId: string): string {
  return `system+communication_channels@${tenantId}.local`
}

function isNonHumanUserKind(kind: unknown): kind is 'service' | 'agent' {
  return kind === 'service' || kind === 'agent'
}

type SystemUserRow = { id?: string; kind?: string | null }

async function querySystemUserRow(
  em: EntityManager,
  tenantId: string,
  emailHashes: readonly string[],
  nonHumanOnly: boolean,
): Promise<SystemUserRow | undefined> {
  const placeholders = emailHashes.map(() => '?').join(', ')
  const kindClause = nonHumanOnly ? " AND kind IN ('service', 'agent')" : ''
  const orderClause = nonHumanOnly
    ? ''
    : " ORDER BY CASE WHEN kind IN ('service', 'agent') THEN 0 ELSE 1 END"
  const rows = await em
    .getConnection()
    .execute<Array<SystemUserRow>>(
      `SELECT id, kind FROM users WHERE email_hash IN (${placeholders}) AND tenant_id = ?${kindClause} AND deleted_at IS NULL${orderClause} LIMIT 1`,
      [...emailHashes, tenantId],
    )
  return Array.isArray(rows) ? rows[0] : undefined
}

/**
 * Idempotently ensure a non-interactive `kind: 'service'` channel system user
 * exists for `tenantId`.
 *
 * Security invariants (#13873):
 *   - Never adopts a `kind: 'human'` (or unknown-kind) row occupying the
 *     convention address; logs a warning and returns `null` so callers fall back
 *     to {@link COMMUNICATION_CHANNELS_SYSTEM_USER_ID}.
 *   - Created with `kind: 'service'`, `passwordHash: null`, `isConfirmed: false`,
 *     `organizationId: null` via MikroORM so `User.email` is encrypted at rest
 *     by `TenantDataEncryptionSubscriber`.
 *   - Runs inside a forked transaction so a concurrent `23505` insert race does
 *     not abort a caller's outer transaction.
 */
export async function ensureCommunicationChannelsSystemUser(
  em: EntityManager,
  tenantId: string,
): Promise<string | null> {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) return null
  const expectedEmail = systemUserEmail(tenantId)
  const emailHashes = lookupHashCandidates(expectedEmail)

  try {
    const existing = await querySystemUserRow(em, tenantId, emailHashes, false)
    if (existing && typeof existing.id === 'string' && existing.id.length > 0) {
      if (isNonHumanUserKind(existing.kind)) return existing.id
      logger.warn('Refusing to adopt human user occupying communication_channels system address', {
        tenantId,
        existingUserId: existing.id,
      })
      return null
    }
  } catch (err) {
    reportTelemetryError(err, {
      module: 'communication_channels',
      code: 'communication_channels.system_user_lookup_failed',
      attributes: { tenantId },
    })
    return null
  }

  const emAny = em as unknown as {
    fork?: () => EntityManager
    getMetadata?: () => { find?: (entity: unknown) => unknown }
  }
  if (typeof emAny.fork !== 'function') return null
  if (typeof emAny.getMetadata !== 'function' || !emAny.getMetadata()?.find?.(User)) return null

  try {
    // Isolate service-user insert and 23505 rollback from the caller's UoW/transaction.
    const forked = emAny.fork()
    const createInEm = async (trx: EntityManager): Promise<string | null> => {
      const user = trx.create(User, {
        email: expectedEmail,
        emailHash: hashForLookup(expectedEmail),
        passwordHash: null,
        isConfirmed: false,
        kind: 'service',
        name: 'Communication Channels System',
        tenantId,
        organizationId: null,
        createdAt: new Date(),
      })
      trx.persist(user)
      await trx.flush()
      return typeof user.id === 'string' && user.id.length > 0 ? user.id : null
    }
    const forkedAny = forked as unknown as {
      transactional?: <T>(cb: (trx: EntityManager) => Promise<T>) => Promise<T>
    }
    return typeof forkedAny.transactional === 'function'
      ? await forkedAny.transactional(createInEm)
      : await createInEm(forked)
  } catch (err) {
    if (isUniqueViolation(err)) {
      try {
        const raced = await querySystemUserRow(em, tenantId, emailHashes, false)
        if (raced && typeof raced.id === 'string' && raced.id.length > 0) {
          if (isNonHumanUserKind(raced.kind)) return raced.id
          logger.warn('Refusing to adopt human user occupying communication_channels system address', {
            tenantId,
            existingUserId: raced.id,
          })
          return null
        }
      } catch (requeryErr) {
        reportTelemetryError(requeryErr, {
          module: 'communication_channels',
          code: 'communication_channels.system_user_lookup_failed',
          attributes: { tenantId },
        })
      }
      return null
    }
    reportTelemetryError(err, {
      module: 'communication_channels',
      code: 'communication_channels.system_user_provision_failed',
      attributes: { tenantId },
    })
    return null
  }
}

export type ResolveCommunicationChannelsSystemUserOptions = {
  /**
   * When `true` and no non-human system user exists yet, provision one
   * server-side via {@link ensureCommunicationChannelsSystemUser} before falling
   * back to `fallbackId` or the sentinel UUID.
   */
  ensure?: boolean
}

/**
 * Resolve a tenant-scoped non-human system user id to attribute inbound channel
 * messages to.
 *
 * Lookup order:
 *   1. Per-tenant non-human (`kind IN ('service', 'agent')`) channel-bot user
 *      (by convention email — see `systemUserEmail`). Human users holding this
 *      address are ignored (#13873).
 *   2. (Optional, when `options.ensure === true`) server-side provisioning of
 *      the `kind: 'service'` system user.
 *   3. (Optional, caller-supplied) seed fallback — a specific override id.
 *   4. Sentinel UUID (`00000000-...`) — backward-compatible default.
 *
 * The function is fail-soft: when the lookup throws, it falls back to the
 * sentinel. The inbound-processor must never refuse to ingest a message
 * because the channel-bot user doesn't exist.
 *
 * @param em            EntityManager scoped to the tenant.
 * @param tenantId      Tenant id for which to resolve the system user.
 * @param fallbackId    Optional caller-supplied fallback used when the
 *                      channel-bot lookup misses.
 * @param options       Optional resolution controls (`ensure`).
 */
export async function resolveCommunicationChannelsSystemUserId(
  em: EntityManager,
  tenantId: string,
  fallbackId?: string | null,
  options?: ResolveCommunicationChannelsSystemUserOptions,
): Promise<string> {
  try {
    const expectedEmail = systemUserEmail(tenantId)
    // Match on `email_hash`, never on `email` (#5599). `users.email` is
    // encrypted at rest with a per-row IV, so its ciphertext is
    // non-deterministic and an equality filter against the plaintext can never
    // hit — which is exactly why the tenant uniqueness index keys on
    // `email_hash` instead (see `auth/data/entities.ts`). The candidate list
    // covers both the keyed `v2:` digest and the legacy unkeyed one, so a
    // deployment that has not yet backfilled still matches.
    //
    // The digests must be computed the same way `auth` writes them
    // (`auth/lib/emailHash.ts` → `hashForLookup(email)`), i.e. with NO hash
    // context. Only non-human accounts (`kind IN ('service', 'agent')`) are
    // accepted so a human user cannot hijack inbound messages or bot ACLs
    // by claiming the convention address (#13873).
    const emailHashes = lookupHashCandidates(expectedEmail)

    if (options?.ensure) {
      const ensuredId = await ensureCommunicationChannelsSystemUser(em, tenantId)
      if (ensuredId) return ensuredId
    } else {
      const row = await querySystemUserRow(em, tenantId, emailHashes, true)
      const id = row?.id
      if (
        typeof id === 'string'
        && id.length > 0
        && (!('kind' in (row ?? {})) || isNonHumanUserKind(row?.kind))
      ) {
        return id
      }
    }
  } catch (err) {
    reportTelemetryError(err, {
      module: 'communication_channels',
      code: 'communication_channels.system_user_lookup_failed',
      attributes: { tenantId },
    })
  }
  if (typeof fallbackId === 'string' && fallbackId.length > 0) return fallbackId
  return COMMUNICATION_CHANNELS_SYSTEM_USER_ID
}
