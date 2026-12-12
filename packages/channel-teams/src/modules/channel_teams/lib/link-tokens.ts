import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { TeamsUserLink, type TeamsUserLinkStatus } from '../data/entities'

export const LINK_TOKEN_TTL_MS = 30 * 60 * 1000
const LINK_TOKEN_BYTES = 32
const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

export type IssuedLinkToken = { token: string; hash: string; expiresAt: Date }

export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function isWellFormedLinkToken(token: unknown): token is string {
  return typeof token === 'string' && LINK_TOKEN_PATTERN.test(token)
}

/** 32 random bytes, base64url. Only the sha256 hash is ever stored. */
export function issueLinkToken(now: Date = new Date()): IssuedLinkToken {
  const token = randomBytes(LINK_TOKEN_BYTES).toString('base64url')
  return { token, hash: hashLinkToken(token), expiresAt: new Date(now.getTime() + LINK_TOKEN_TTL_MS) }
}

export function linkTokenHashMatches(storedHash: string | null | undefined, token: string): boolean {
  if (!storedHash || !SHA256_HEX_PATTERN.test(storedHash)) return false
  const expected = Buffer.from(storedHash, 'hex')
  const actual = Buffer.from(hashLinkToken(token), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export type TeamsLinkScope = { tenantId: string; organizationId: string }

export type TeamsUserLinkRecord = {
  id: string
  tenantId: string
  organizationId: string
  userId?: string | null
  status: TeamsUserLinkStatus
  teamsTenantId: string
  aadObjectId: string
  teamsUserId: string
  conversationId: string
  serviceUrl: string
  displayName?: string | null
  linkTokenHash?: string | null
  linkTokenExpiresAt?: Date | null
  lastError?: string | null
  linkedAt?: Date | null
  updatedAt: Date
  deletedAt?: Date | null
}

export type TeamsUserLinkCreate = Omit<TeamsUserLinkRecord, 'id' | 'updatedAt' | 'deletedAt'>
export type TeamsUserLinkPatch = Partial<Omit<TeamsUserLinkRecord, 'id' | 'tenantId' | 'organizationId' | 'aadObjectId'>>

export type ClaimLinkInput = {
  scope: TeamsLinkScope
  linkId: string
  tokenHash: string
  userId: string
  now: Date
}

export interface TeamsLinkRepository {
  /** Tenant-wide: the (tenant_id, aad_object_id) unique index spans organizations. */
  findByAadObjectId(tenantId: string, aadObjectId: string): Promise<TeamsUserLinkRecord | null>
  findByTokenHash(scope: TeamsLinkScope, tokenHash: string): Promise<TeamsUserLinkRecord | null>
  findByUser(scope: TeamsLinkScope, userId: string): Promise<TeamsUserLinkRecord | null>
  create(data: TeamsUserLinkCreate): Promise<TeamsUserLinkRecord>
  update(link: TeamsUserLinkRecord, patch: TeamsUserLinkPatch): Promise<TeamsUserLinkRecord>
  /**
   * Atomically: soft-delete the caller's other links in the tenant, then bind the pending link whose
   * token hash still matches. Returns false (and changes nothing) when the token was consumed meanwhile.
   */
  claim(input: ClaimLinkInput): Promise<boolean>
}

export function createOrmTeamsLinkRepository(em: EntityManager): TeamsLinkRepository {
  const findOne = (where: Record<string, unknown>, scope: { tenantId: string; organizationId?: string }) =>
    findOneWithDecryption(em, TeamsUserLink, { ...where, deletedAt: null } as never, undefined, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId ?? null,
    }) as Promise<TeamsUserLink | null>

  return {
    findByAadObjectId: (tenantId, aadObjectId) => findOne({ tenantId, aadObjectId }, { tenantId }),
    findByTokenHash: (scope, tokenHash) =>
      findOne({ tenantId: scope.tenantId, organizationId: scope.organizationId, linkTokenHash: tokenHash }, scope),
    findByUser: (scope, userId) =>
      findOne({ tenantId: scope.tenantId, organizationId: scope.organizationId, userId }, scope),
    async create(data) {
      const link = em.create(TeamsUserLink, data as never)
      await em.persist(link).flush()
      return link
    },
    async update(link, patch) {
      // Entity flush (not nativeUpdate) so the encryption subscriber encrypts display_name.
      em.assign(link as TeamsUserLink, patch as never)
      await em.flush()
      return link
    },
    async claim({ scope, linkId, tokenHash, userId, now }) {
      return em.transactional(async (tx) => {
        await tx.nativeUpdate(
          TeamsUserLink,
          { tenantId: scope.tenantId, userId, deletedAt: null, id: { $ne: linkId } },
          { deletedAt: now, linkTokenHash: null, linkTokenExpiresAt: null, updatedAt: now },
        )
        const affected = await tx.nativeUpdate(
          TeamsUserLink,
          {
            id: linkId,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            linkTokenHash: tokenHash,
            status: 'pending',
            deletedAt: null,
            linkTokenExpiresAt: { $gt: now },
          },
          {
            userId,
            status: 'active',
            linkedAt: now,
            linkTokenHash: null,
            linkTokenExpiresAt: null,
            lastError: null,
            updatedAt: now,
          },
        )
        if (affected !== 1) throw new LinkClaimLostError()
        return true
      }).catch((error: unknown) => {
        if (error instanceof LinkClaimLostError) return false
        throw error
      })
    },
  }
}

class LinkClaimLostError extends Error {
  constructor() {
    super('[internal] Teams link token was consumed concurrently')
  }
}

export type LinkPreview = {
  linkId: string
  displayName: string | null
  expiresAt: string
  updatedAt: string
}

export type ConfirmScope = TeamsLinkScope & { userId: string }

/**
 * Resolves a usable token within the caller's tenant + organization only. Any miss (malformed,
 * unknown, foreign scope, expired, already used, not pending) is the same `null`, so callers answer
 * one uniform 404 and nothing about other tenants leaks.
 */
export async function findUsableLink(
  repo: TeamsLinkRepository,
  scope: TeamsLinkScope,
  token: unknown,
  now: Date = new Date(),
): Promise<TeamsUserLinkRecord | null> {
  if (!isWellFormedLinkToken(token)) return null
  const link = await repo.findByTokenHash(scope, hashLinkToken(token))
  if (!link || link.deletedAt) return null
  if (link.tenantId !== scope.tenantId || link.organizationId !== scope.organizationId) return null
  if (link.status !== 'pending') return null
  if (!link.linkTokenExpiresAt || link.linkTokenExpiresAt.getTime() <= now.getTime()) return null
  if (!linkTokenHashMatches(link.linkTokenHash, token)) return null
  return link
}

export function toLinkPreview(link: TeamsUserLinkRecord): LinkPreview {
  return {
    linkId: link.id,
    displayName: link.displayName ?? null,
    expiresAt: (link.linkTokenExpiresAt as Date).toISOString(),
    updatedAt: link.updatedAt.toISOString(),
  }
}

export type ConfirmLinkResult =
  | { ok: true; link: TeamsUserLinkRecord }
  | { ok: false; reason: 'not_found' | 'conflict' }

/**
 * Binds the token's pending link to the logged-in OM user. `beforeClaim` runs once the link is
 * resolved (optimistic-lock check); it may throw to abort.
 */
export async function confirmLinkToken(
  repo: TeamsLinkRepository,
  scope: ConfirmScope,
  token: unknown,
  options: { now?: Date; beforeClaim?: (link: TeamsUserLinkRecord) => void } = {},
): Promise<ConfirmLinkResult> {
  const now = options.now ?? new Date()
  const link = await findUsableLink(repo, scope, token, now)
  if (!link) return { ok: false, reason: 'not_found' }
  if (link.userId && link.userId !== scope.userId) return { ok: false, reason: 'conflict' }
  options.beforeClaim?.(link)
  const claimed = await repo.claim({
    scope,
    linkId: link.id,
    tokenHash: hashLinkToken(token as string),
    userId: scope.userId,
    now,
  })
  if (!claimed) return { ok: false, reason: 'not_found' }
  return {
    ok: true,
    link: {
      ...link,
      userId: scope.userId,
      status: 'active',
      linkedAt: now,
      linkTokenHash: null,
      linkTokenExpiresAt: null,
      lastError: null,
      updatedAt: now,
    },
  }
}
