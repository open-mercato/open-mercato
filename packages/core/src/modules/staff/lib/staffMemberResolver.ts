import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { StaffTeamMember } from '../data/entities'
import { resolveTimesheetStaffUserId } from './time-tracking/principal'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export async function findCurrentTimesheetStaffMember(
  em: EntityManager,
  auth: AuthContext,
  scope: { tenantId: string; organizationId: string },
): Promise<StaffTeamMember | null> {
  const userId = resolveTimesheetStaffUserId(auth)
  if (!userId) return null
  return findOneWithDecryption(em, StaffTeamMember, { userId, ...scope, deletedAt: null }, {}, scope)
}

/**
 * Every staff member linked to the user inside one tenant, optionally narrowed to
 * one organization, oldest first within each organization.
 *
 * `StaffTeamMember` is organization-scoped, so a user who is staff in two
 * organizations of the same tenant has two rows. Staff-member create and update
 * also allow linking several rows of one organization to the same user. The
 * lookup is always bound to the trusted tenant (a missing tenant resolves to no
 * member, never to a cross-tenant search) and to the organization when one is
 * given.
 *
 * Ownership rule: inside one organization every staff member linked to the user
 * is the user's own, so ownership checks accept any of them
 * (`getOwnStaffMemberIds`). Where one record has to act for the user (the default
 * author of a new entry, AI tools), it is the primary one: the oldest by
 * `createdAt`, then by id (`getStaffMemberByUserId`). Rows in several
 * organizations with no organization selected are ambiguous and resolve to none.
 *
 * `staff_team_members.user_id` is a uuid column, so a principal id that is not a
 * uuid (an API key's `api_key:<id>` subject) cannot belong to a staff member and
 * resolves to an empty list without querying. An empty tenant or organization id
 * (the enricher/interceptor context sentinel for "no organization in scope") is
 * read as missing, never as an id.
 */
export async function getStaffMembersByUserId(
  em: EntityManager,
  userId: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<StaffTeamMember[]> {
  if (!isUuid(userId)) return []
  const tenant = tenantId || null
  if (!isUuid(tenant)) return []
  const organization = organizationId || null
  if (organization !== null && !isUuid(organization)) return []
  return findWithDecryption(
    em,
    StaffTeamMember,
    organization
      ? { userId, tenantId: tenant, organizationId: organization, deletedAt: null }
      : { userId, tenantId: tenant, deletedAt: null },
    { orderBy: { organizationId: 'asc', createdAt: 'asc', id: 'asc' } },
    { tenantId: tenant, organizationId: organization },
  )
}

/** Whether the members belong to more than one organization. */
export function spansSeveralOrganizations(members: Pick<StaffTeamMember, 'organizationId'>[]): boolean {
  return new Set(members.map((member) => member.organizationId)).size > 1
}

/**
 * The ids of the user's own staff members: every row linked to the user in the
 * organization, or, without one, in the single organization the user is staff
 * in. Empty when the user has no staff member there, or when the rows span
 * several organizations and none is selected.
 */
export async function getOwnStaffMemberIds(
  em: EntityManager,
  userId: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<string[]> {
  const members = await getStaffMembersByUserId(em, userId, tenantId, organizationId)
  if (spansSeveralOrganizations(members)) return []
  return members.map((member) => member.id)
}

/**
 * The user's primary staff member in the given tenant and organization: the
 * oldest of their own rows (see the ownership rule on `getStaffMembersByUserId`).
 * Returns null if the user has no linked staff member there.
 *
 * Without an organization the answer is only defined when all of the user's
 * rows are in one organization of the tenant. A user with memberships in several
 * organizations resolves to null instead of an arbitrary one of them, so a caller
 * can never act as, or scope a query to, the wrong organization's staff record.
 * Callers that serve a multi-organization view use `getStaffMembersByUserId`
 * instead; ownership checks use `getOwnStaffMemberIds`.
 */
export async function getStaffMemberByUserId(
  em: EntityManager,
  userId: string,
  tenantId: string | null,
  organizationId: string | null,
): Promise<StaffTeamMember | null> {
  const members = await getStaffMembersByUserId(em, userId, tenantId, organizationId)
  if (members.length === 0 || spansSeveralOrganizations(members)) return null
  return members[0]
}
