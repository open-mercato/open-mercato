import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { CustomFieldEntityConfig } from '@open-mercato/core/modules/entities/data/entities'
import { ensureCustomFieldDefinitions } from '@open-mercato/core/modules/entities/lib/field-definitions'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { multiplyMoney, restoreMoney, serializeMoney } from '@open-mercato/shared/lib/money'
import { seedRecordId, type SeedScope, type SqlRow } from '@open-mercato/shared/lib/perfSeed'
import { E } from '@open-mercato/core/generated/entities.ids.generated'
import { StaffSupportRoutingRule } from '@open-mercato/core/modules/staff/data/entities'
import {
  STAFF_TEAM_MEMBER_ACTIVITY_CUSTOM_FIELD_SETS,
  STAFF_TEAM_MEMBER_CUSTOM_FIELD_SETS,
  STAFF_TEAM_MEMBER_FIELDSETS,
} from '@open-mercato/core/modules/staff/lib/customFields'
import { isStaffOptionalPeerEnabled } from '@open-mercato/core/modules/staff/lib/optionalModules'
import { seedStaffActivityTypes, seedStaffAddressTypes } from '@open-mercato/core/modules/staff/lib/seeds'
import { seedSupportTicketCategories, SUPPORT_TICKET_CATEGORY_DICTIONARY_KEY } from '@open-mercato/core/modules/staff/lib/support/dictionaries'
import { DEFAULT_TASK_STATUS_TEMPLATE } from '@open-mercato/core/modules/staff/lib/timesheets-tasks/defaultStatusTemplate'
import { STATUS_POSITION_GAP } from '@open-mercato/core/modules/staff/lib/timesheets-tasks/statusPositions'
import {
  CUSTOMER_ACCOUNT_NAMES,
  DEFAULT_ACTIVITY_TYPES,
  DEFAULT_ADDRESS_TYPES,
  DEFAULT_SUPPORT_CATEGORIES,
  PROJECT_BUDGET_KINDS,
  PROJECT_COLOR_POOL,
  PROJECT_HOURLY_RATES,
  PROJECT_NAME_PREFIXES,
  PROJECT_NAME_SUFFIXES,
  PROJECT_STATUSES,
  PROJECT_TYPES,
  ROLE_TEMPLATES,
  TEAM_NAMES,
  TIME_TAG_SEEDS,
  type StaffPerfProfile,
} from './profile'
import type {
  StaffDictionaryEntryRef,
  StaffProjectRef,
  StaffSeedDictionaries,
  StaffSeedRefs,
  StaffSetupTable,
  StaffTaskStatusRef,
  StaffTeamRef,
  StaffTeamRoleRef,
  StaffTimeTagRef,
} from './types'

const STAFF_ACTIVITY_TYPE_DICTIONARY_KEY = 'staff-activity-types'
const STAFF_ADDRESS_TYPE_DICTIONARY_KEY = 'staff-address-types'

export async function validateStaffPerfScope(
  em: EntityManager,
  scope: SeedScope,
  owners: readonly string[],
): Promise<string | null> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, isActive: true, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!organization) {
    return 'The organization must be active and belong to the selected tenant.'
  }

  if (owners.length > 0) {
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: [...owners] }, tenantId: scope.tenantId, deletedAt: null },
      { fields: ['id'] },
      scope,
    )
    if (users.length !== owners.length) {
      return 'Every owner must be an existing user of the selected tenant.'
    }
  }

  return null
}

async function ensureStaffCustomFieldConfig(em: EntityManager, scope: SeedScope): Promise<void> {
  const now = new Date()
  let config = await em.findOne(CustomFieldEntityConfig, {
    entityId: E.staff.staff_team_member,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (!config) {
    config = em.create(CustomFieldEntityConfig, {
      entityId: E.staff.staff_team_member,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
  }
  config.configJson = {
    fieldsets: STAFF_TEAM_MEMBER_FIELDSETS,
    singleFieldsetPerRecord: false,
  }
  config.isActive = true
  config.updatedAt = now
  em.persist(config)

  await ensureCustomFieldDefinitions(em, STAFF_TEAM_MEMBER_CUSTOM_FIELD_SETS, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  await ensureCustomFieldDefinitions(em, STAFF_TEAM_MEMBER_ACTIVITY_CUSTOM_FIELD_SETS, {
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  await em.flush()
}

export async function ensureStaffPerfPrerequisites(em: EntityManager, scope: SeedScope): Promise<void> {
  await seedStaffActivityTypes(em, scope)
  await seedStaffAddressTypes(em, scope)
  await seedSupportTicketCategories(em, scope)
  await ensureStaffCustomFieldConfig(em, scope)
}

export function defaultStaffSeedDictionaries(): StaffSeedDictionaries {
  return {
    activityTypes: DEFAULT_ACTIVITY_TYPES.map((entry) => ({ ...entry })),
    addressTypes: DEFAULT_ADDRESS_TYPES.map((entry) => ({ ...entry })),
    supportCategories: DEFAULT_SUPPORT_CATEGORIES.map((entry) => ({ ...entry })),
  }
}

async function loadDictionaryEntries(
  em: EntityManager,
  scope: SeedScope,
  key: string,
  fallback: readonly StaffDictionaryEntryRef[],
): Promise<StaffDictionaryEntryRef[]> {
  if (!isStaffOptionalPeerEnabled('dictionaries')) {
    return fallback.map((entry) => ({ ...entry }))
  }
  const dictionary = await em.findOne(Dictionary, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    key,
    deletedAt: null,
  })
  if (!dictionary || !dictionary.isActive) {
    return fallback.map((entry) => ({ ...entry }))
  }
  const entries = await em.find(
    DictionaryEntry,
    {
      dictionary,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    { orderBy: { position: 'asc', value: 'asc' } },
  )
  if (!entries.length) {
    return fallback.map((entry) => ({ ...entry }))
  }
  return entries.map((entry) => ({
    value: entry.value,
    label: entry.label || entry.value,
    icon: entry.icon ?? null,
    color: entry.color ?? null,
  }))
}

export async function loadStaffPerfDictionaries(
  em: EntityManager,
  scope: SeedScope,
): Promise<StaffSeedDictionaries> {
  const [activityTypes, addressTypes, supportCategories] = await Promise.all([
    loadDictionaryEntries(em, scope, STAFF_ACTIVITY_TYPE_DICTIONARY_KEY, DEFAULT_ACTIVITY_TYPES),
    loadDictionaryEntries(em, scope, STAFF_ADDRESS_TYPE_DICTIONARY_KEY, DEFAULT_ADDRESS_TYPES),
    loadDictionaryEntries(em, scope, SUPPORT_TICKET_CATEGORY_DICTIONARY_KEY, DEFAULT_SUPPORT_CATEGORIES),
  ])
  return { activityTypes, addressTypes, supportCategories }
}

export async function loadExistingSupportRoutingCategories(
  em: EntityManager,
  scope: SeedScope,
): Promise<Set<string>> {
  const existing = await em.find(
    StaffSupportRoutingRule,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
    },
    { fields: ['categoryValue'] },
  )
  return new Set(existing.map((row) => row.categoryValue ?? ''))
}

function isoDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000)
}

export type SetupBundle = {
  refs: StaffSeedRefs
  rows: Record<StaffSetupTable, SqlRow[]>
}

export function buildStaffSetupBundle(input: {
  profile: StaffPerfProfile
  tier?: 'XS' | 'S' | 'M' | 'L'
  scope: SeedScope
  namespace: string
  anchor: Date
  teamCount: number
  projectCount: number
  owners: readonly string[]
  dictionaries: StaffSeedDictionaries
  existingRoutingCategories?: ReadonlySet<string>
}): SetupBundle {
  const { profile, scope, namespace, anchor, teamCount, projectCount, owners, dictionaries } = input
  const tierKey = input.tier ?? 'XS'
  const rolesPerTeam = profile.tiers[tierKey].rolesPerTeam
  const existingRoutingCategories = input.existingRoutingCategories ?? new Set<string>()
  const createdAt = addDays(anchor, -120)
  const namespaceShort = seedRecordId(namespace, 'ns-tag').replace(/-/g, '').slice(0, 6)

  const teams: StaffTeamRef[] = []
  const teamRows: SqlRow[] = []
  for (let teamIndex = 0; teamIndex < teamCount; teamIndex += 1) {
    const id = seedRecordId(namespace, 'team', teamIndex)
    const baseName = TEAM_NAMES[teamIndex % TEAM_NAMES.length]
    const cycle = Math.floor(teamIndex / TEAM_NAMES.length)
    const name = cycle > 0 ? `${baseName} ${cycle + 1}` : baseName
    teams.push({ id, name })
    teamRows.push({
      id,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      name,
      description: `Performance fixture squad for ${name.toLowerCase()}.`,
      is_active: teamIndex % 10 !== 9,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
    })
  }

  const roles: StaffTeamRoleRef[] = []
  const roleRows: SqlRow[] = []
  for (let teamIndex = 0; teamIndex < teamCount; teamIndex += 1) {
    const team = teams[teamIndex]
    for (let roleOrdinal = 0; roleOrdinal < rolesPerTeam; roleOrdinal += 1) {
      const globalRoleIndex = teamIndex * rolesPerTeam + roleOrdinal
      const template = ROLE_TEMPLATES[globalRoleIndex % ROLE_TEMPLATES.length]
      const id = seedRecordId(namespace, 'role', teamIndex, roleOrdinal)
      const name = `${template.name} (${team.name})`
      roles.push({ id, teamId: team.id, name })
      roleRows.push({
        id,
        tenant_id: scope.tenantId,
        organization_id: scope.organizationId,
        team_id: team.id,
        name,
        description: `${template.name} role in ${team.name}.`,
        appearance_icon: template.icon,
        appearance_color: template.color,
        created_at: createdAt,
        updated_at: createdAt,
        deleted_at: null,
      })
    }
  }

  const tags: StaffTimeTagRef[] = []
  const tagRows: SqlRow[] = []
  const totalTags = Math.min(profile.tagCount, TIME_TAG_SEEDS.length)
  for (let tagIndex = 0; tagIndex < totalTags; tagIndex += 1) {
    const seed = TIME_TAG_SEEDS[tagIndex]
    const id = seedRecordId(namespace, 'time-tag', tagIndex)
    const slug = `${seed.slug}-${namespaceShort}`
    tags.push({ id, slug, label: seed.label, color: seed.color })
    tagRows.push({
      id,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      slug,
      label: seed.label,
      color: seed.color,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
    })
  }

  const projects: StaffProjectRef[] = []
  const projectRows: SqlRow[] = []
  const taskStatusRows: SqlRow[] = []
  for (let projectIndex = 0; projectIndex < projectCount; projectIndex += 1) {
    const id = seedRecordId(namespace, 'project', projectIndex)
    const prefix = PROJECT_NAME_PREFIXES[projectIndex % PROJECT_NAME_PREFIXES.length]
    const suffix = PROJECT_NAME_SUFFIXES[Math.floor(projectIndex / PROJECT_NAME_PREFIXES.length) % PROJECT_NAME_SUFFIXES.length]
    const cycle = Math.floor(projectIndex / (PROJECT_NAME_PREFIXES.length * PROJECT_NAME_SUFFIXES.length))
    const name = cycle > 0 ? `${prefix} — ${suffix} ${cycle + 1}` : `${prefix} — ${suffix}`
    const code = `P${id.replace(/-/g, '').slice(0, 4).toUpperCase()}${String(projectIndex + 1).padStart(3, '0')}`
    const status = PROJECT_STATUSES[projectIndex % PROJECT_STATUSES.length]
    const budgetKind = PROJECT_BUDGET_KINDS[projectIndex % PROJECT_BUDGET_KINDS.length]
    const currencyCode = profile.currencies[projectIndex % profile.currencies.length]
    const rateMoney = restoreMoney({
      amount: PROJECT_HOURLY_RATES[projectIndex % PROJECT_HOURLY_RATES.length],
      currencyCode,
      currencyDecimalPlaces: 2,
    })
    const hourlyRate = serializeMoney(rateMoney).amount
    const budgetHours = 240 + (projectIndex % 6) * 120
    const budgetValue =
      budgetKind === 'none'
        ? null
        : budgetKind === 'hours'
          ? String(budgetHours)
          : serializeMoney(multiplyMoney(rateMoney, budgetHours)).amount

    const customerId = seedRecordId(namespace, 'synthetic-customer', projectIndex % CUSTOMER_ACCOUNT_NAMES.length)
    const customerName = CUSTOMER_ACCOUNT_NAMES[projectIndex % CUSTOMER_ACCOUNT_NAMES.length]
    const ownerUserId = owners.length > 0 ? owners[projectIndex % owners.length] : null
    const startDate = isoDateOnly(addDays(anchor, -(90 + (projectIndex % 45))))

    const statuses: StaffTaskStatusRef[] = DEFAULT_TASK_STATUS_TEMPLATE.map((entry, statusIndex) => {
      const statusId = seedRecordId(namespace, 'task-status', projectIndex, entry.slug)
      taskStatusRows.push({
        id: statusId,
        tenant_id: scope.tenantId,
        organization_id: scope.organizationId,
        time_project_id: id,
        name: entry.defaultLabel,
        slug: entry.slug,
        color: entry.color,
        position: (statusIndex + 1) * STATUS_POSITION_GAP,
        is_default: entry.isDefault,
        is_done: entry.isDone,
        created_at: createdAt,
        updated_at: createdAt,
        deleted_at: null,
      })
      return {
        id: statusId,
        slug: entry.slug,
        name: entry.defaultLabel,
        isDefault: entry.isDefault,
        isDone: entry.isDone,
      }
    })

    projects.push({
      id,
      code,
      name,
      status,
      budgetKind,
      hourlyRate,
      currencyCode,
      billableByDefault: projectIndex % 5 !== 4,
      customerId,
      customerName,
      statuses,
    })

    projectRows.push({
      id,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      name,
      customer_id: customerId,
      customer_snapshot: JSON.stringify({ displayName: customerName, kind: 'company' }),
      code,
      description: `${name} performance benchmark engagement (${code}).`,
      project_type: PROJECT_TYPES[projectIndex % PROJECT_TYPES.length],
      color: PROJECT_COLOR_POOL[projectIndex % PROJECT_COLOR_POOL.length],
      status,
      owner_user_id: ownerUserId,
      cost_center: `CC-${100 + (projectIndex % 9) * 100}`,
      start_date: startDate,
      hourly_rate: hourlyRate,
      currency_code: currencyCode,
      billable_by_default: projectIndex % 5 !== 4,
      budget_kind: budgetKind,
      budget_value: budgetValue,
      budget_warn_at_percent: 80,
      budget_alerted_at_percent: budgetKind !== 'none' && projectIndex % 4 === 0 ? 80 : null,
      default_assignee_staff_member_id: null,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
    })
  }

  const routingRuleRows: SqlRow[] = []
  const routingRuleIds: string[] = []
  const routingRuleCategories: Array<string | null> = []
  const desiredRoutingCategories: Array<string | null> = [
    null,
    ...dictionaries.supportCategories.map((category) => category.value),
  ]
  desiredRoutingCategories.forEach((categoryValue, index) => {
    const normalizedKey = categoryValue ?? ''
    if (existingRoutingCategories.has(normalizedKey)) return
    const ruleId = seedRecordId(namespace, 'support-routing-rule', normalizedKey || 'fallback')
    const targetProject = projects[index % projects.length]
    routingRuleIds.push(ruleId)
    routingRuleCategories.push(categoryValue)
    routingRuleRows.push({
      id: ruleId,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      category_value: categoryValue,
      time_project_id: targetProject.id,
      is_active: true,
      created_at: createdAt,
      updated_at: createdAt,
      deleted_at: null,
    })
  })

  return {
    refs: {
      owners: [...owners],
      dictionaries,
      teams,
      roles,
      tags,
      projects,
      routingRuleIds,
      routingRuleCategories,
    },
    rows: {
      staff_teams: teamRows,
      staff_team_roles: roleRows,
      staff_time_tags: tagRows,
      staff_time_projects: projectRows,
      staff_time_task_statuses: taskStatusRows,
      staff_support_routing_rules: routingRuleRows,
    },
  }
}
