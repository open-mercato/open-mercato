import { randomUUID } from 'node:crypto'
import type { TeamsLinkRepository, TeamsUserLinkRecord } from '../link-tokens'

/** Test double that enforces the same partial unique indexes as the migration. */
export function createInMemoryLinkRepo(options: { loseClaimRace?: boolean } = {}) {
  const rows: TeamsUserLinkRecord[] = []
  const live = () => rows.filter((row) => !row.deletedAt)
  const assertUnique = (candidate: TeamsUserLinkRecord) => {
    for (const row of live()) {
      if (row.id === candidate.id || row.tenantId !== candidate.tenantId) continue
      if (row.aadObjectId === candidate.aadObjectId) throw new Error('unique violation: tenant_aad')
      if (candidate.userId && row.userId === candidate.userId) throw new Error('unique violation: tenant_user')
    }
  }
  const repo: TeamsLinkRepository = {
    async findByAadObjectId(tenantId, aadObjectId) {
      return live().find((row) => row.tenantId === tenantId && row.aadObjectId === aadObjectId) ?? null
    },
    async findByTokenHash(scope, tokenHash) {
      return (
        live().find(
          (row) =>
            row.tenantId === scope.tenantId && row.organizationId === scope.organizationId && row.linkTokenHash === tokenHash,
        ) ?? null
      )
    },
    async findByUser(scope, userId) {
      return (
        live().find(
          (row) => row.tenantId === scope.tenantId && row.organizationId === scope.organizationId && row.userId === userId,
        ) ?? null
      )
    },
    async create(data) {
      const row: TeamsUserLinkRecord = { ...data, id: randomUUID(), updatedAt: new Date(), deletedAt: null }
      assertUnique(row)
      rows.push(row)
      return row
    },
    async update(link, patch) {
      const row = rows.find((entry) => entry.id === link.id)
      if (!row) throw new Error('missing row')
      const next = { ...row, ...patch, updatedAt: new Date(row.updatedAt.getTime() + 1) }
      assertUnique(next)
      Object.assign(row, next)
      return row
    },
    async claim({ scope, linkId, tokenHash, userId, now }) {
      if (options.loseClaimRace) return false
      const target = live().find(
        (row) =>
          row.id === linkId &&
          row.tenantId === scope.tenantId &&
          row.organizationId === scope.organizationId &&
          row.linkTokenHash === tokenHash &&
          row.status === 'pending' &&
          !!row.linkTokenExpiresAt &&
          row.linkTokenExpiresAt > now,
      )
      if (!target) return false
      for (const row of live()) {
        if (row.tenantId === scope.tenantId && row.userId === userId && row.id !== linkId) {
          Object.assign(row, { deletedAt: now, linkTokenHash: null, linkTokenExpiresAt: null })
        }
      }
      const next = { ...target, userId, status: 'active' as const, linkedAt: now, linkTokenHash: null, linkTokenExpiresAt: null, updatedAt: now }
      assertUnique(next)
      Object.assign(target, next)
      return true
    },
  }
  return { repo, rows }
}
