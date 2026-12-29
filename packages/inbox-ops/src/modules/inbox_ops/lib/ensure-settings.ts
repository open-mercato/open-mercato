import { randomUUID } from 'node:crypto'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { InboxSettings } from '../data/entities'

export interface EnsureInboxSettingsScope {
  tenantId: string
  organizationId: string
}

export interface EnsureInboxSettingsResult {
  // The manager the returned `settings` row is actually managed by — a
  // concurrent-bootstrap recovery returns a clean fork, never the manager
  // whose insert just failed, so callers must flush further writes through
  // this manager rather than the one they passed in.
  em: EntityManager
  settings: InboxSettings
}

function isUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) return true
  if (!error || typeof error !== 'object') return false
  if ((error as { code?: string }).code === '23505') return true
  const message = (error as { message?: string }).message
  return typeof message === 'string' && message.includes('duplicate key')
}

async function findExisting(em: EntityManager, scope: EnsureInboxSettingsScope) {
  return findOneWithDecryption(
    em,
    InboxSettings,
    { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    undefined,
    scope,
  )
}

// Lazily bootstraps the tenant's InboxSettings row when missing — e.g. a
// tenant provisioned before this module existed and never ran setup.ts's
// onTenantCreated hook. Idempotent: a second call finds the row just created.
export async function ensureInboxSettings(
  em: EntityManager,
  scope: EnsureInboxSettingsScope,
): Promise<EnsureInboxSettingsResult> {
  const existing = await findExisting(em, scope)
  if (existing) return { em, settings: existing }

  const domain = (process.env.INBOX_OPS_DOMAIN?.trim() || 'inbox.mercato.local').toLowerCase()
  const slug = scope.organizationId.slice(0, 8).toLowerCase()
  let manager = em
  for (let attempt = 0; ; attempt++) {
    const suffix = attempt === 0 ? '' : '-' + randomUUID()
    const settings = manager.create(InboxSettings, {
      ...scope, inboxAddress: `ops-${slug}${suffix}@${domain}`, isActive: true,
    })
    manager.persist(settings)
    try {
      await manager.flush()
      return { em: manager, settings }
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      manager = manager.fork()
      const winner = await findExisting(manager, scope)
      if (winner) return { em: manager, settings: winner }
      if (attempt >= 2) throw error
    }
  }
}
