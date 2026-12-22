import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'

export type ScheduleRecipientInput =
  | { type: 'user'; userId: string }
  | { type: 'role'; roleId: string }
  | { type: 'email'; email: string }

const MAX_RECIPIENTS = 200

function readRecipients(raw: unknown): ScheduleRecipientInput[] {
  if (!Array.isArray(raw)) return []
  const out: ScheduleRecipientInput[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.type === 'user' && typeof record.userId === 'string') out.push({ type: 'user', userId: record.userId })
    else if (record.type === 'role' && typeof record.roleId === 'string') out.push({ type: 'role', roleId: record.roleId })
    else if (record.type === 'email' && typeof record.email === 'string') out.push({ type: 'email', email: record.email })
  }
  return out
}

export type ResolvedScheduleRecipients = {
  /** Internal recipients (users, role members) with their identity — each runs with their own ACL. */
  users: Array<{ userId: string; email: string }>
  /** External addresses with no identity in the tenant. */
  externalEmails: string[]
}

/**
 * Resolve schedule recipients within the schedule's organization. `user`
 * and `role` recipients resolve through live user/role membership (deleted
 * users and roles drop out; role recipients expand to their users); users
 * whose home organization is a different organization are excluded.
 * Tenant-wide users (no home organization) are included. An `email`
 * recipient that belongs to a user of the organization is treated as that
 * user (delivered with their own ACL); only addresses without a user stay
 * external. Capped at
 * `MAX_RECIPIENTS` identities + addresses.
 */
export async function resolveScheduleRecipients(
  em: EntityManager,
  raw: unknown,
  scope: { tenantId: string; organizationId: string },
): Promise<ResolvedScheduleRecipients> {
  const recipients = readRecipients(raw)
  const userIds = new Set<string>()
  const external = new Set<string>()
  const roleIds = recipients.filter((r): r is { type: 'role'; roleId: string } => r.type === 'role').map((r) => r.roleId)
  for (const r of recipients) {
    if (r.type === 'user') userIds.add(r.userId)
    if (r.type === 'email') {
      const email = r.email.trim().toLowerCase()
      if (email.includes('@')) external.add(email)
    }
  }
  if (roleIds.length) {
    const memberships = await findWithDecryption(
      em,
      UserRole,
      { role: { $in: roleIds }, deletedAt: null } as Record<string, unknown>,
      { populate: ['user', 'role'] } as Record<string, unknown>,
      scope,
    )
    for (const membership of memberships) {
      const role = membership.role as { tenantId?: string; deletedAt?: Date | null } | undefined
      if (role && (role.deletedAt || (role.tenantId && role.tenantId !== scope.tenantId))) continue
      const user = membership.user as { id?: string } | string | undefined
      const id = typeof user === 'string' ? user : user?.id
      if (id) userIds.add(id)
    }
  }
  if (external.size) {
    const hashes = Array.from(external).flatMap((email) => emailHashLookupValues(email))
    const matched = await findWithDecryption(
      em,
      User,
      { emailHash: { $in: hashes }, tenantId: scope.tenantId, deletedAt: null } as Record<string, unknown>,
      {},
      scope,
    )
    for (const user of matched) {
      const homeOrganizationId = (user as { organizationId?: string | null }).organizationId ?? null
      if (homeOrganizationId && homeOrganizationId !== scope.organizationId) continue
      userIds.add(String(user.id))
    }
  }
  const users: Array<{ userId: string; email: string }> = []
  const internalEmails = new Set<string>()
  if (userIds.size) {
    const rows = await findWithDecryption(
      em,
      User,
      { id: { $in: Array.from(userIds) }, tenantId: scope.tenantId, deletedAt: null } as Record<string, unknown>,
      {},
      scope,
    )
    for (const user of rows) {
      const homeOrganizationId = (user as { organizationId?: string | null }).organizationId ?? null
      if (homeOrganizationId && homeOrganizationId !== scope.organizationId) continue
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : ''
      if (!email.includes('@') || internalEmails.has(email)) continue
      internalEmails.add(email)
      users.push({ userId: String(user.id), email })
    }
  }
  const cappedUsers = users.slice(0, MAX_RECIPIENTS)
  const externalEmails = Array.from(external)
    .filter((email) => !internalEmails.has(email))
    .slice(0, Math.max(0, MAX_RECIPIENTS - cappedUsers.length))
  return { users: cappedUsers, externalEmails }
}

/**
 * @deprecated Flattens identities to addresses; schedules now deliver per
 * recipient identity via `resolveScheduleRecipients`. Kept for callers that
 * only need the address list.
 */
export async function resolveRecipientEmails(
  em: EntityManager,
  raw: unknown,
  scope: { tenantId: string; organizationId: string },
  options: { allowExternal: boolean },
): Promise<{ emails: string[]; droppedExternal: number }> {
  const resolved = await resolveScheduleRecipients(em, raw, scope)
  const emails = resolved.users.map((user) => user.email)
  if (options.allowExternal) emails.push(...resolved.externalEmails)
  return {
    emails: emails.slice(0, MAX_RECIPIENTS),
    droppedExternal: options.allowExternal ? 0 : resolved.externalEmails.length,
  }
}
