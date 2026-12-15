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

export async function loadCustomerMergePreviews(
  em: EntityManager,
  kind: CustomerMergeKind,
  records: CustomerMergeRecord[],
  scope: EntityMergeScope,
  recordAccess?: RecordReadGuard,
) {
  const entityIds = records.map((record) => record.entity.id)
  const profileIds = records.map((record) => record.profile.id)
  const loadValues = (entityId: string, ids: string[]) => loadCustomFieldValues({
    em, entityId, recordIds: ids,
    tenantIdByRecord: Object.fromEntries(ids.map((id) => [id, scope.tenantId])),
    organizationIdByRecord: Object.fromEntries(ids.map((id) => [id, scope.organizationId])),
    tenantFallbacks: [scope.tenantId],
  })
  const [addresses, entityValues, profileValues, routing] = await Promise.all([
    findWithDecryption(em, CustomerAddress, { ...scope, entity: { $in: entityIds } }, { orderBy: { createdAt: 'ASC' } }, scope),
    loadValues(CUSTOMER_ENTITY_ID, entityIds),
    loadValues(customerMergeProfileEntityId(kind), profileIds),
    kind === 'person' ? resolvePersonCustomFieldRouting(em, scope.tenantId, scope.organizationId)
      : resolveCompanyCustomFieldRouting(em, scope.tenantId, scope.organizationId),
  ])
  const owners = await findWithDecryption(em, User, { tenantId: scope.tenantId, id: { $in: records.flatMap((record) => record.entity.ownerUserId ? [record.entity.ownerUserId] : []) } }, {}, scope)
  const rawCompanies = kind === 'person' ? await findWithDecryption(em, CustomerEntity, { ...scope, kind: 'company', deletedAt: null,
    id: { $in: records.flatMap((record) => (record.profile as CustomerPersonProfile).company?.id ? [(record.profile as CustomerPersonProfile).company!.id] : []) },
  }, {}, scope) : []
  const companies = recordAccess
    ? await recordAccess.filterRows(CUSTOMER_ENTITY_ID, rawCompanies, (company) => company.id)
    : rawCompanies
  const mergeValues = kind === 'person' ? mergePersonCustomFieldValues : mergeCompanyCustomFieldValues
  return records.map((record) => ({
    id: record.entity.id,
    profileId: record.profile.id,
    organizationId: record.entity.organizationId,
    createdAt: record.entity.createdAt.toISOString(),
    updatedAt: record.entity.updatedAt.toISOString(),
    fields: customerMergeFields(record),
    fieldLabels: {
      ownerUserId: owners.find((owner) => owner.id === record.entity.ownerUserId)?.name ?? null,
      companyEntityId: companies.find((company) => company.id === (record.profile as CustomerPersonProfile).company?.id)?.displayName ?? null,
    },
    customFields: normalizeCustomFieldResponse(mergeValues(routing,
      entityValues[record.entity.id] ?? {}, profileValues[record.profile.id] ?? {})) ?? {},
    addresses: addresses.filter((address) => address.entity.id === record.entity.id).map((address) => ({
      id: address.id, name: address.name ?? null, purpose: address.purpose ?? null,
      companyName: address.companyName ?? null, addressLine1: address.addressLine1,
      addressLine2: address.addressLine2 ?? null, city: address.city ?? null,
      region: address.region ?? null, postalCode: address.postalCode ?? null, country: address.country ?? null,
      buildingNumber: address.buildingNumber ?? null, flatNumber: address.flatNumber ?? null,
      latitude: address.latitude ?? null, longitude: address.longitude ?? null, isPrimary: address.isPrimary,
    })),
  }))
}
