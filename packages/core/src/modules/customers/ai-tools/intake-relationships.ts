import { z } from 'zod'
import { badRequest, conflict, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { expectedRecordVersionFor } from '@open-mercato/shared/lib/ai/api-operation-runner'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { entityRoleCreateSchema, personCompanyEmploymentEndSchema } from '../data/validators'
import { runCustomerApi } from './api-operation'
import { resolveFollowUpTarget } from './follow-up-target'
import { checkIntakeReferences } from './intake-records'
import { toIso } from './_shared'
import { translateCustomerToolMessage } from './translations'
import type { CustomersAiToolDefinition, CustomersToolContext } from './types'

const target = entityRoleCreateSchema.pick({ entityType: true, entityId: true }).strict()
const listRolesInput = target.extend({
  includeRoleTypes: z.boolean().optional().describe('Include roleTypes with the configured values and labels available for assignment in the active organization.'),
})
type Target = z.infer<typeof target>
type Role = Target & {
  id: string
  roleType: string
  userId: string
  userName?: string | null
  updatedAt: string
}
const roleInput = target.extend({
  action: z.enum(['assign', 'reassign', 'remove']),
  roleId: z.string().uuid().optional(),
  roleType: entityRoleCreateSchema.shape.roleType.optional().describe('For assign, copy the exact roleTypes[].value from list_entity_roles with includeRoleTypes enabled.'),
  userId: z.string().uuid().optional().describe('The login userId returned by list_assignable_owners. A staff profile ID cannot be assigned.'),
}).refine(({ action, roleId, roleType, userId }) => {
  if (action === 'assign') return !roleId && Boolean(roleType && userId)
  return Boolean(roleId) && !roleType && (action === 'remove' ? !userId : Boolean(userId))
})

function rolesPath({ entityType, entityId }: Target) {
  return `/customers/${entityType === 'person' ? 'people' : 'companies'}/${entityId}/roles`
}

async function listRoles(ctx: CustomersToolContext, input: Target, tool: CustomersAiToolDefinition) {
  const { items } = await runCustomerApi<{ items: Role[] }>(ctx, { method: 'GET', path: rolesPath(input) }, tool)
  return items.filter((role) => role.entityId === input.entityId && role.entityType === input.entityType)
    .map(({ id, roleType, userId, userName, updatedAt }) => ({ id, roleType, userId, userName, updatedAt }))
}

type RoleTypeEntry = { organizationId: string; value: string; label: string | null }

async function configuredRoleTypes(ctx: CustomersToolContext, input: Target, tool: CustomersAiToolDefinition) {
  const requiredFeatures = tool.requiredFeatures ?? []
  if (!authorizeFeatures(requiredFeatures, { grantedFeatures: ctx.userFeatures, unrestricted: ctx.isSuperAdmin })) {
    throw forbidden(await translateCustomerToolMessage('customers.errors.access_denied', 'Access denied'))
  }
  const targetId = input.entityType === 'person' ? { personId: input.entityId } : { companyId: input.entityId }
  const { tenantId, organizationId } = await resolveFollowUpTarget(ctx, targetId, requiredFeatures)
  const { items } = await runCustomerApi<{ items: RoleTypeEntry[] }>(ctx, {
    method: 'GET', path: '/customers/dictionaries/person-company-roles', query: { organizationId },
  }, tool)
  // The role command accepts only the target organization and its ancestors.
  // Other organizations can be visible to the same operator.
  const assignable = new Set([organizationId])
  if (items.some((entry) => entry.organizationId !== organizationId)) {
    const hierarchy = ctx.container.resolve<OrganizationHierarchyService>('organizationHierarchyService')
    const ancestors = await hierarchy.resolveAncestorIds({ tenantId, organizationId })
    if (!ancestors) throw forbidden(await translateCustomerToolMessage('customers.errors.organization_forbidden', 'Organization not accessible'))
    for (const id of ancestors) assignable.add(id)
  }
  return items.flatMap(({ organizationId: ownerId, value, label }) => {
    const token = entityRoleCreateSchema.shape.roleType.safeParse(value)
    if (!assignable.has(ownerId) || !token.success || token.data !== value) return []
    return [{ value, label: label || value }]
  })
}

const listEntityRoles: CustomersAiToolDefinition = {
  name: 'customers.list_entity_roles',
  displayName: 'List customer roles',
  description: 'List staff roles on one person or company. Each item has an assignment id and an assignee userId. Set includeRoleTypes to true to discover available roleTypes, including inherited values, even when there are no assignments.',
  inputSchema: listRolesInput,
  requiredFeatures: ['customers.roles.view'],
  tags: ['read', 'customers'],
  isMutation: false,
  async handler(raw, ctx) {
    const { includeRoleTypes, ...input } = listRolesInput.parse(raw)
    if (!includeRoleTypes) await checkIntakeReferences(ctx, listEntityRoles, input.entityId)
    const roleTypes = includeRoleTypes ? await configuredRoleTypes(ctx, input, listEntityRoles) : undefined
    return { ...input, items: await listRoles(ctx, input, listEntityRoles), ...(roleTypes ? { roleTypes } : {}) }
  },
}

const manageRole: CustomersAiToolDefinition = {
  name: 'customers.manage_entity_role',
  displayName: 'Manage customer role',
  description: 'Assign a role to a person or company with a userId from list_assignable_owners and an exact roleTypes[].value from list_entity_roles with includeRoleTypes=true. Reassign or remove an existing assignment using its roleId.',
  inputSchema: roleInput,
  requiredFeatures: ['customers.roles.view', 'customers.roles.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: (raw) => roleInput.parse(raw).action === 'remove',
  async loadBeforeRecord(raw, ctx) {
    const input = roleInput.parse(raw)
    const { roleId, roleType, userId, entityId } = input
    const entityType = 'customers.entityRole'
    if (!roleId) {
      const options = await configuredRoleTypes(ctx, input, manageRole)
      if (!options.some(({ value }) => value === roleType)) {
        throw badRequest(await translateCustomerToolMessage('customers.errors.invalid_role_type', 'Role type is not configured in the dictionary'))
      }
      await checkIntakeReferences(ctx, manageRole, undefined, userId)
      return { recordId: 'new', entityType, recordVersion: null, before: {}, after: { entityId, roleType, userId } }
    }
    await checkIntakeReferences(ctx, manageRole, entityId, userId)
    const role = (await listRoles(ctx, input, manageRole)).find((item) => item.id === roleId)
    const recordVersion = toIso(role?.updatedAt)
    if (!role || !recordVersion) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.roleUnavailable', 'Role unavailable for this customer'))
    const before = { entityId, roleType: role.roleType, userId: role.userId }
    return {
      recordId: role.id, entityType, recordVersion, before,
      after: input.action === 'remove' ? {} : { ...before, userId },
      display: { before: { userId: role.userName ?? role.userId } },
    }
  },
  async handler(raw, ctx) {
    const input = roleInput.parse(raw)
    const { entityId, action, roleId, roleType, userId } = input
    await checkIntakeReferences(ctx, manageRole, entityId, userId)
    const version = roleId ? expectedRecordVersionFor(ctx, roleId) : null
    if (roleId && ctx.approvedPendingActionId && !version) {
      throw conflict(await translateCustomerToolMessage('customers.aiTools.errors.roleUnavailable', 'Role unavailable for this customer'))
    }
    const result = await runCustomerApi<{ id?: string }>(ctx, {
      method: action === 'assign' ? 'POST' : action === 'reassign' ? 'PUT' : 'DELETE',
      path: rolesPath(input),
      ...(roleId && action === 'remove' ? { query: { roleId, expectedRoleUpdatedAt: version } } : {}),
      ...(roleId && action === 'reassign' ? { query: { roleId }, expectedUpdatedAt: version } : {}),
      ...(userId ? { body: roleType ? { roleType, userId } : { userId } } : {}),
    }, manageRole)
    const operation = action === 'assign' ? 'create' : action === 'reassign' ? 'update' : 'delete'
    return {
      recordId: roleId ?? result.id,
      commandName: `customers.entityRoles.${operation}`,
      after: action === 'remove' ? null : { entityId, userId, roleType },
    }
  },
}

const linkInput = z.strictObject({
  action: z.enum(['link', 'make_primary', 'unlink', 'end']),
  personId: z.string().uuid(),
  companyId: z.string().uuid(),
  isPrimary: z.boolean().optional(),
  endedOn: z.iso.date().optional(),
  timezone: z.string().max(120).optional(),
}).refine(({ action, isPrimary, endedOn, timezone }) => {
  if (action !== 'link' && isPrimary !== undefined) return false
  if (action === 'end') return personCompanyEmploymentEndSchema.safeParse({ endedOn, timezone }).success
  return endedOn === undefined && timezone === undefined
})

const manageLink: CustomersAiToolDefinition = {
  name: 'customers.manage_person_company_link',
  displayName: 'Manage company affiliation',
  description: 'Link or reactivate a person at a company, optionally as primary. Use make_primary for an existing link, end with endedOn (YYYY-MM-DD) and optional timezone to retain employment history, or unlink only to correct a mistaken association. Supply customer entity IDs, never profile IDs.',
  inputSchema: linkInput,
  requiredFeatures: ['customers.people.view', 'customers.companies.view', 'customers.people.manage'],
  tags: ['write', 'customers'],
  isMutation: true,
  isDestructive: (raw) => ['unlink', 'end'].includes(linkInput.parse(raw).action),
  async loadBeforeRecord(raw, ctx) {
    const input = linkInput.parse(raw)
    const { action, personId, companyId } = input
    const { person, companies } = await runCustomerApi<{
      person: { id: string; displayName: string; updatedAt: string; organizationId: string }
      companies: Array<{ id: string; displayName: string; isPrimary: boolean }>
    }>(ctx, { method: 'GET', path: `/customers/people/${personId}` }, manageLink)
    if (person.id !== personId || person.organizationId !== ctx.organizationId) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.personUnavailable', 'Person unavailable'))
    const current = companies.find((company) => company.id === companyId)
    let recordVersion = toIso(person.updatedAt)
    let companyName = current?.displayName
    if (action === 'link') {
      if (current) throw conflict(await translateCustomerToolMessage('customers.aiTools.errors.companyAlreadyLinked', 'Company already linked to this person'))
      const { company } = await runCustomerApi<{ company: { id: string; displayName: string; organizationId: string } }>(
        ctx, { method: 'GET', path: `/customers/companies/${companyId}` }, manageLink,
      )
      if (company.id !== companyId || company.organizationId !== person.organizationId) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.companyUnavailable', 'Company unavailable'))
      companyName = company.displayName
    } else {
      if (!current) throw notFound(await translateCustomerToolMessage('customers.aiTools.errors.affiliationUnavailable', 'Active affiliation unavailable'))
      const { items } = await runCustomerApi<{ items: Array<{ id: string; updatedAt: string | null }> }>(ctx, {
        method: 'GET', path: `/customers/companies/${companyId}/people`,
        query: { employmentStatus: 'active', search: person.displayName, pageSize: 100 },
      }, manageLink)
      recordVersion = toIso(items.find((entry) => entry.id === personId)?.updatedAt)
    }
    if (!recordVersion) throw new Error('[internal] Missing company affiliation version')
    const before = { linked: Boolean(current), isPrimary: Boolean(current?.isPrimary) }
    const linked = action === 'link' || action === 'make_primary'
    const isPrimary = linked && (action === 'make_primary' || input.isPrimary === true || companies.length === 0)
    return {
      recordId: personId, entityType: 'customers.personCompanyLink', recordVersion, before,
      after: { ...input, linked, isPrimary },
      display: { after: { personId: person.displayName, companyId: companyName } },
    }
  },
  async handler(raw, ctx) {
    const { action, personId, companyId, isPrimary, endedOn, timezone } = linkInput.parse(raw)
    const base = `/customers/people/${personId}/companies`
    const path = `${base}/${companyId}`
    const expectedUpdatedAt = expectedRecordVersionFor(ctx, personId)
    const operations = {
      link: { method: 'POST', path: base, body: { companyId, isPrimary } },
      make_primary: { method: 'PATCH', path, body: { isPrimary: true } },
      unlink: { method: 'DELETE', path },
      end: { method: 'POST', path: `${path}/end`, body: { endedOn, timezone } },
    } as const
    const commands = { link: 'create', make_primary: 'update', unlink: 'delete', end: 'endEmployment' }
    const response = await runCustomerApi<{ result?: { id: string; isPrimary: boolean } }>(
      ctx, { ...operations[action], expectedUpdatedAt }, manageLink,
    )
    return {
      recordId: personId,
      commandName: `customers.personCompanyLinks.${commands[action]}`,
      after: { personId, companyId, action, endedOn, isPrimary: response.result?.isPrimary, linkId: response.result?.id },
    }
  },
}

const intakeRelationshipTools: CustomersAiToolDefinition[] = [manageLink, listEntityRoles, manageRole]

export default intakeRelationshipTools
