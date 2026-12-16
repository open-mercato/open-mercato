import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityMergeScope } from '@open-mercato/shared/lib/entities/merge-participants'
import {
  CustomerEntity, CustomerPersonProfile, CustomerCompanyProfile, CustomerCompanyBilling, CustomerAddress,
} from '../data/entities'
import { loadRelationshipTypesByCompanyIds } from './companyRelationshipTypes'
import {
  CUSTOMER_ENTITY_ID, PERSON_ENTITY_ID, COMPANY_ENTITY_ID,
  resolvePersonCustomFieldRouting, resolveCompanyCustomFieldRouting,
  mergePersonCustomFieldValues, mergeCompanyCustomFieldValues,
} from './customFieldRouting'

export type CustomerMergeKind = 'person' | 'company'
export type CustomerMergeProfile = CustomerPersonProfile | CustomerCompanyProfile
export type CustomerMergeRecord = {
  entity: CustomerEntity
  profile: CustomerMergeProfile
  billing: CustomerCompanyBilling | null
  relationshipTypes?: string[]
}

export function customerMergeProfileEntityId(kind: CustomerMergeKind): string {
  return kind === 'person' ? PERSON_ENTITY_ID : COMPANY_ENTITY_ID
}

export function customerMergeFields(record: CustomerMergeRecord) {
  const { entity, profile, billing } = record
  const common = {
    displayName: entity.displayName,
    description: entity.description ?? null,
    ownerUserId: entity.ownerUserId ?? null,
    primaryEmail: entity.primaryEmail ?? null,
    primaryPhone: entity.primaryPhone ?? null,
    status: entity.status ?? null,
    lifecycleStage: entity.lifecycleStage ?? null,
    source: entity.source ?? null,
    temperature: entity.temperature ?? null,
    renewalQuarter: entity.renewalQuarter ?? null,
    isActive: entity.isActive,
    nextInteraction: entity.nextInteractionAt && entity.nextInteractionName ? {
      at: entity.nextInteractionAt.toISOString(), name: entity.nextInteractionName,
      refId: entity.nextInteractionRefId ?? null, icon: entity.nextInteractionIcon ?? null,
      color: entity.nextInteractionColor ?? null,
    } : null,
  }
  if (entity.kind === 'person') {
    const person = profile as CustomerPersonProfile
    return {
      ...common,
      firstName: person.firstName ?? null, lastName: person.lastName ?? null,
      preferredName: person.preferredName ?? null, jobTitle: person.jobTitle ?? null,
      department: person.department ?? null, seniority: person.seniority ?? null,
      timezone: person.timezone ?? null, linkedInUrl: person.linkedInUrl ?? null,
      twitterUrl: person.twitterUrl ?? null, companyEntityId: person.company?.id ?? null,
    }
  }
  const company = profile as CustomerCompanyProfile
  return {
    ...common,
    legalName: company.legalName ?? null, brandName: company.brandName ?? null,
    domain: company.domain ?? null, websiteUrl: company.websiteUrl ?? null,
    industry: company.industry ?? null, sizeBucket: company.sizeBucket ?? null,
    annualRevenue: company.annualRevenue ?? null, taxId: company.taxId ?? null,
    bankName: billing?.bankName ?? null, bankAccountMasked: billing?.bankAccountMasked ?? null,
    paymentTerms: billing?.paymentTerms ?? null, preferredCurrency: billing?.preferredCurrency ?? null,
    relationshipType: record.relationshipTypes ?? [],
  }
}

export async function loadCustomerMergeRecords(
  em: EntityManager, kind: CustomerMergeKind, ids: string[], scope: EntityMergeScope, lock = false,
): Promise<CustomerMergeRecord[]> {
  const entities = await findWithDecryption(em, CustomerEntity, {
    ...scope, id: { $in: ids }, kind, deletedAt: null,
  }, { orderBy: { id: 'ASC' }, ...(lock ? { lockMode: LockMode.PESSIMISTIC_WRITE as const, refresh: true } : {}) }, scope)
  const profileOptions = { orderBy: { id: 'ASC' as const }, ...(lock ? { lockMode: LockMode.PESSIMISTIC_WRITE as const, refresh: true } : {}) }
  const profiles: CustomerMergeProfile[] = kind === 'person'
    ? await findWithDecryption(em, CustomerPersonProfile, { ...scope, entity: { $in: ids } }, profileOptions, scope)
    : await findWithDecryption(em, CustomerCompanyProfile, { ...scope, entity: { $in: ids } }, profileOptions, scope)
  const billings = kind === 'company'
    ? await findWithDecryption(em, CustomerCompanyBilling, { ...scope, entity: { $in: ids } }, profileOptions, scope)
    : []
  const relationshipTypes = kind === 'company'
    ? await loadRelationshipTypesByCompanyIds(em, { companyIds: ids, tenantId: scope.tenantId, organizationIds: [scope.organizationId] })
    : new Map<string, string[]>()
  return entities.flatMap((entity) => {
    const profile = profiles.find((candidate) => candidate.entity.id === entity.id)
    return profile ? [{ entity, profile, billing: billings.find((billing) => billing.entity.id === entity.id) ?? null,
      relationshipTypes: relationshipTypes.get(entity.id) ?? [] }] : []
  })
}

const CUSTOMER_ADDRESS_ENTITY_ID = 'customers:customer_address'
const CUSTOMER_COMPANY_BILLING_ENTITY_ID = 'customers:customer_company_billing'

async function projectNonNullRecord(
  recordAccess: RecordReadGuard | undefined,
  entityId: string,
  record: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!recordAccess?.isActive) return record
  const nonNull: Record<string, unknown> = {}
  const nullKeys: string[] = []
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) {
      if (value === null) nullKeys.push(key)
    } else {
      nonNull[key] = value
    }
  }
  const projected = Object.keys(nonNull).length > 0
    ? await recordAccess.projectRecord(entityId, nonNull)
    : {}
  const result: Record<string, unknown> = { ...projected }
  for (const key of nullKeys) {
    result[key] = null
  }
  return result
}

async function projectCustomFieldMap(
  recordAccess: RecordReadGuard | undefined,
  entityIds: readonly string[],
  values: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!recordAccess?.isActive || Object.keys(values).length === 0) return values
  let current = values
  for (const entityId of entityIds) {
    current = await projectNonNullRecord(recordAccess, entityId, current)
  }
  return current
}

export async function loadCustomerMergePreviews(
  em: EntityManager,
  kind: CustomerMergeKind,
  records: CustomerMergeRecord[],
  scope: EntityMergeScope,
  recordAccess?: RecordReadGuard,
) {
  const profileEntityId = customerMergeProfileEntityId(kind)
  const entityIds = records.map((record) => record.entity.id)
  const profileIds = records.map((record) => record.profile.id)
  const loadValues = (entityId: string, ids: string[]) => loadCustomFieldValues({
    em, entityId, recordIds: ids,
    tenantIdByRecord: Object.fromEntries(ids.map((id) => [id, scope.tenantId])),
    organizationIdByRecord: Object.fromEntries(ids.map((id) => [id, scope.organizationId])),
    tenantFallbacks: [scope.tenantId],
  })
  const [rawAddresses, entityValues, profileValues, routing] = await Promise.all([
    findWithDecryption(em, CustomerAddress, { ...scope, entity: { $in: entityIds } }, { orderBy: { createdAt: 'ASC' } }, scope),
    loadValues(CUSTOMER_ENTITY_ID, entityIds),
    loadValues(profileEntityId, profileIds),
    kind === 'person' ? resolvePersonCustomFieldRouting(em, scope.tenantId, scope.organizationId)
      : resolveCompanyCustomFieldRouting(em, scope.tenantId, scope.organizationId),
  ])
  const addresses = recordAccess
    ? await recordAccess.filterRows(CUSTOMER_ADDRESS_ENTITY_ID, rawAddresses, (address) => address.id)
    : rawAddresses
  const owners = await findWithDecryption(em, User, { tenantId: scope.tenantId, id: { $in: records.flatMap((record) => record.entity.ownerUserId ? [record.entity.ownerUserId] : []) } }, {}, scope)
  const rawCompanies = kind === 'person' ? await findWithDecryption(em, CustomerEntity, { ...scope, kind: 'company', deletedAt: null,
    id: { $in: records.flatMap((record) => (record.profile as CustomerPersonProfile).company?.id ? [(record.profile as CustomerPersonProfile).company!.id] : []) },
  }, {}, scope) : []
  const companies = recordAccess
    ? await recordAccess.filterRows(CUSTOMER_ENTITY_ID, rawCompanies, (company) => company.id)
    : rawCompanies
  const projectedCompanies = recordAccess?.isActive && companies.length > 0
    ? await recordAccess.projectRows(
      CUSTOMER_ENTITY_ID,
      companies.map((company) => ({
        id: company.id,
        ...(company.displayName != null ? { displayName: company.displayName } : {}),
      })),
    )
    : companies.map((company) => ({ id: company.id, displayName: company.displayName }))
  const companyLabelById = new Map(
    projectedCompanies.map((company) => [
      company.id,
      typeof company.displayName === 'string' ? company.displayName : null,
    ]),
  )
  const readableCompanyIds = new Set(companies.map((company) => company.id))
  const mergeValues = kind === 'person' ? mergePersonCustomFieldValues : mergeCompanyCustomFieldValues
  const fieldEntityIds = kind === 'company'
    ? [CUSTOMER_ENTITY_ID, profileEntityId, CUSTOMER_COMPANY_BILLING_ENTITY_ID]
    : [CUSTOMER_ENTITY_ID, profileEntityId]
  const customFieldEntityIds = [CUSTOMER_ENTITY_ID, profileEntityId]

  return Promise.all(records.map(async (record) => {
    const rawFields: Record<string, unknown> = { ...customerMergeFields(record) }
    if (recordAccess?.isActive && record.entity.nextInteractionAt && record.entity.nextInteractionName) {
      const projectedNext = await projectNonNullRecord(recordAccess, CUSTOMER_ENTITY_ID, {
        nextInteractionAt: record.entity.nextInteractionAt.toISOString(),
        nextInteractionName: record.entity.nextInteractionName,
        nextInteractionRefId: record.entity.nextInteractionRefId ?? null,
        nextInteractionIcon: record.entity.nextInteractionIcon ?? null,
        nextInteractionColor: record.entity.nextInteractionColor ?? null,
      })
      rawFields.nextInteraction =
        typeof projectedNext.nextInteractionAt === 'string' && typeof projectedNext.nextInteractionName === 'string'
          ? {
              at: projectedNext.nextInteractionAt,
              name: projectedNext.nextInteractionName,
              refId: typeof projectedNext.nextInteractionRefId === 'string' ? projectedNext.nextInteractionRefId : null,
              icon: typeof projectedNext.nextInteractionIcon === 'string' ? projectedNext.nextInteractionIcon : null,
              color: typeof projectedNext.nextInteractionColor === 'string' ? projectedNext.nextInteractionColor : null,
            }
          : null
    }
    const linkedCompanyId = kind === 'person'
      ? (record.profile as CustomerPersonProfile).company?.id ?? null
      : null
    const companyReadable = linkedCompanyId !== null && (!recordAccess?.isActive || readableCompanyIds.has(linkedCompanyId))
    if (kind === 'person' && !companyReadable) {
      rawFields.companyEntityId = null
    }
    let projectedFields = rawFields
    if (recordAccess?.isActive) {
      for (const entityId of fieldEntityIds) {
        projectedFields = await projectNonNullRecord(recordAccess, entityId, projectedFields)
      }
    }

    const rawEntityCustom = await projectCustomFieldMap(recordAccess, [CUSTOMER_ENTITY_ID], entityValues[record.entity.id] ?? {})
    const rawProfileCustom = await projectCustomFieldMap(recordAccess, [profileEntityId], profileValues[record.profile.id] ?? {})
    const normalizedCustom = normalizeCustomFieldResponse(mergeValues(routing, rawEntityCustom, rawProfileCustom)) ?? {}
    const projectedCustomFields = await projectCustomFieldMap(recordAccess, customFieldEntityIds, normalizedCustom)

    const recordAddresses = addresses
      .filter((address) => address.entity.id === record.entity.id)
      .map((address): Record<string, unknown> => ({
        id: address.id, name: address.name ?? null, purpose: address.purpose ?? null,
        companyName: address.companyName ?? null, addressLine1: address.addressLine1,
        addressLine2: address.addressLine2 ?? null, city: address.city ?? null,
        region: address.region ?? null, postalCode: address.postalCode ?? null, country: address.country ?? null,
        buildingNumber: address.buildingNumber ?? null, flatNumber: address.flatNumber ?? null,
        latitude: address.latitude ?? null, longitude: address.longitude ?? null, isPrimary: address.isPrimary,
      }))
    const projectedAddresses = recordAccess?.isActive
      ? await Promise.all(recordAddresses.map((address) => projectNonNullRecord(recordAccess, CUSTOMER_ADDRESS_ENTITY_ID, address)))
      : recordAddresses

    const ownerVisible = record.entity.ownerUserId != null && projectedFields.ownerUserId === record.entity.ownerUserId
    const companyVisible = companyReadable && linkedCompanyId !== null && projectedFields.companyEntityId === linkedCompanyId

    return {
      id: record.entity.id,
      profileId: record.profile.id,
      organizationId: record.entity.organizationId,
      createdAt: record.entity.createdAt.toISOString(),
      updatedAt: record.entity.updatedAt.toISOString(),
      fields: projectedFields,
      fieldLabels: {
        ownerUserId: ownerVisible
          ? owners.find((owner) => owner.id === record.entity.ownerUserId)?.name ?? null
          : null,
        companyEntityId: companyVisible ? companyLabelById.get(linkedCompanyId) ?? null : null,
      },
      customFields: projectedCustomFields,
      addresses: projectedAddresses,
    }
  }))
}
